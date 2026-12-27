// Coordinate the session manuscript even when there is no mounted view. Leave tool arguments, permissions and results to Harness.
import {workspaceRoot,workspaceScope,writePolicy} from './files.mjs'
import {randomUUID} from 'node:crypto'
import {basename,dirname,isAbsolute,matchesGlob,relative,resolve} from 'node:path'

// DSH reports these refusals before publishing a file. Never infer a retry from error text.
const refused=new Set(['FS_STALE_VERSION','FS_EDIT_NOT_FOUND','FS_PATCH_MISMATCH','FS_AMBIGUOUS_EDIT','FS_NOT_OBSERVED'])

// Range reads use a literal path. A filename in a copy command isn't a read request.
const rangeReader=/\b(?:Get-Content|gc|cat|type|ReadAllText|ReadLines|ReadAllLines|readFileSync|readFile|read_text|read_bytes|open|head|tail|sed|awk|cut|dd)\b/i
function mentionsFile(args,cwd,file) {
  const local=relative(resolve(cwd,args.workdir||'.'),file).replaceAll('\\','/')
  const absolute=file.replaceAll('\\','/')
  const operand=[absolute,local,'./'+local].map(s=>RegExp.escape(s)).join('|')
  return new RegExp('(?:^|[\\s\\x22\\x27(,=])(?:'+operand+')(?=$|[\\s\\x22\\x27),;|])',process.platform==='win32'?'i':'').test(args.command.replaceAll('\\','/'))
}

function searches(ctx,root,target,include) {
  if(!ctx.fs.contains(root,target))return false
  if(!include)return true
  const path=relative(ctx.fs.processPath(root),ctx.fs.processPath(target))
  return matchesGlob(include.includes('/')?path:basename(path),include)
}

function paths(name,a) {
  if(name==='grep')return [a?.path??'.']
  if(['read','write','edit'].includes(name))return [a?.file_path]
  if(name==='str_replace_editor')return [a?.path]
  if(name==='apply_patch' && typeof a?.input==='string')
    return [...a.input.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+)$/gm)].map(m=>m[1].trim())
  return []
}

export function nativeBridge(ctx,request,active,onFailure=()=>{},guard) {
  const locks=new Set(), operations=new WeakMap(), reads=new WeakMap()
  const key=p=>p.targetKey??ctx.fs.processPath(p)
  const operation=(target,actor)=>{
    return operations.get(actor?.token??actor)?.get(key(target))
  }
  for(const kind of ['write','edit','delete'])ctx.on?.('fs/'+kind+'-intent',async(target,actor,next)=>{
    const prior=await next(), op=operation(target,actor)
    if(!op?.version)return prior
    if(prior && prior.version!==op.version){
      op.refused=true
      throw Error('宿主观察版本与文稿不符，已停止')
    }
    return prior??(kind==='write'?{kind:'replaceIfVersion',version:op.version}:{version:op.version})
  })
  ctx.on?.('fs/observed',(target,info,actor)=>{
    const op=operation(target,actor)
    if(op)op.observed=info
  })
  return async (exec,next)=>{
    const session=exec.agent?.session,sid=session?.id,a=exec.arguments
    if(exec.host || !sid || !active.size)return next()
    const shell=['pwsh','bash'].includes(exec.name) && typeof a?.command==='string' && rangeReader.test(a.command)
    const names=paths(exec.name,a).filter(p=>typeof p==='string')
    if(!shell && !names.length)return next()
    const panes=active.get(sid)
    const peers=[...(panes?.peers??(panes?[panes]:[]))]
    const others=[]
    for(const pane of active.values()){
      if(pane===panes || !pane.book?.key)continue
      if(pane.book.sid===sid)peers.push(pane)
      else others.push(pane)
    }
    if(!peers.length && !others.length)return next()
    for(const {book} of peers){
      if(!book || book.observationGeneration===book.generation)continue
      if(book.documentId)reads.get(session)?.delete(book.key)
      else reads.delete(session)
      book.observationGeneration=book.generation
    }
    if(shell && ![...peers,...others].some(p=>a.command.toLowerCase().includes(basename(p.path).toLowerCase())))return next()
    // Capture the open DSH turn before any await. Appended messages share its start sequence.
    const start=ctx.agents?.turnBoundaryOf(session).openTurnStartSeq
    const turnId=Number.isSafeInteger(start) && start>=0 ? sid+':'+start : undefined
    const {roots,anchor:workspace}=await workspaceScope(ctx,sid,exec.signal)
    const cwd=exec.name==='str_replace_editor'?undefined:ctx.workingDirectory?await ctx.workingDirectory.ensure(exec.agent,exec.signal):workspace
    const files=new Map(),resolvedPaths=new Map()
    for(const path of names){
      const target=await ctx.fs.resolve(path,{cwd,signal:exec.signal})
      files.set(key(target),target)
      resolvedPaths.set(path,key(target))
    }
    // Native tools resolve relative names against their own cwd. An ambiguous
    // operand must not accidentally edit a namesake in the starting directory.
    const reading=shell||exec.name==='grep'||exec.name==='read'||(exec.name==='str_replace_editor' && a.command==='view')
    if(!reading&&(roots.length>1||!roots.includes(workspace))&&names.some(path=>!isAbsolute(path)&&peers.some(p=>
      basename(p.path).toLowerCase()===basename(path).toLowerCase())))throw Error('请使用文稿的绝对 file_path')
    if(guard&&!shell&&!['grep','read'].includes(exec.name)&&!(exec.name==='str_replace_editor'&&a.command==='view'))await guard(sid,files.keys())
    const matches=[]
    for(const pane of peers){
      const root=pane.book?.root??workspace
      if(!roots.includes(root)||pane.book?.anchor&&pane.book.anchor!==workspace){
        if(files.has(pane.book?.key))throw Error('文稿工作区已切换')
        continue
      }
      const target=await ctx.fs.resolve(pane.path,{cwd:root,signal:exec.signal})
      const file=key(target)
      const hit=shell ? mentionsFile(a,cwd,ctx.fs.processPath(target))
        : files.has(file) || (exec.name==='grep' && searches(ctx,files.values().next().value,target,a.include))
      if(hit){
        if(pane.book && pane.book.key!==file)throw Error('文稿的实际文件目标已变化，请重新打开')
        matches.push({...pane,file,target})
      }
    }
    // Another session may have this same file open, including under an alias.
    // A foreign tool never saves that session's draft or acquires its AI history.
    for(const pane of others){
      const {key:file,root}=pane.book
      if(!roots.includes(root) || matches.some(p=>p.file===file))continue
      if(!files.has(file) && !shell && exec.name!=='grep')continue
      const target=files.get(file)??await ctx.fs.resolve(pane.path,{cwd:root,signal:exec.signal})
      if(key(target)!==file)continue
      if(shell && !mentionsFile(a,cwd,ctx.fs.processPath(target)))continue
      if(exec.name==='grep' && !files.has(file) && !searches(ctx,files.values().next().value,target,a.include))continue
      matches.push({...pane,file,target,foreign:true})
    }
    if(!matches.length)return next()
    if(exec.name==='apply_patch'&&/^[*]{3} Move to:/m.test(a.input)){
      const folders=new Set([...files.values()].map(file=>dirname(ctx.fs.processPath(file))))
      if(folders.size>1)throw Error('请在文稿所在目录重命名，跨目录请另存副本')
    }
    const guarded=matches.some(p=>p.book)
    if(exec.name==='write' && typeof a.content==='string' && Buffer.byteLength(a.content)>1024*1024)
      throw Error('文稿不能超过 1 MiB，未写入')
    // A binding captured before path resolution must still match at commit.
    const batch=new Map(matches.map(({file,target})=>[file,{target}]))
    if(matches.some(p=>p.at && Date.now()-p.at>5000))throw Error('编辑器未连接，请先核对文稿')
    if([...batch.keys()].some(file=>locks.has(file)))throw Error('文稿正在执行文件操作，停止并报告')
    for(const file of batch.keys())locks.add(file)
    const id=randomUUID(),token=exec.token??exec
    const begun=[]
    async function end(error,stale=false){
      const started=begun.splice(0),failures=[]
      for(const pane of started){
        try {
          const op=batch.get(pane.file)
          const reply=await request(pane.book?.sid??sid,{action:'nativeEnd',...(pane.book?.documentId && {documentId:pane.book.documentId}),id,failed:error,stale,version:op.observed?.version,committed:!reading && !!op.observed},pane.owner)
          if(!reply.success)throw Error(reply.error||'文件操作已执行，编辑器同步未确认，勿重复写入')
        } catch(e){failures.push(e)}
      }
      if(failures.length)throw Error(failures.map(e=>e.message).join('；'))
    }
    let retry=false
    try {
      exec.signal?.throwIfAborted()
      for(const pane of matches){
        const begin=await request(pane.book?.sid??sid,{action:'nativeBegin',...(pane.book?.documentId && {documentId:pane.book.documentId}),id,turnId,path:pane.path,epoch:pane.epoch,reading,...(pane.foreign && {foreign:true})},pane.owner,exec.signal)
        if(!begin.success)throw Error(begin.error||'编辑器未确认保存')
        begun.push(pane)
        if(pane.owner && !begin.version)throw Error('编辑器缺少文件版本')
        const op=batch.get(pane.file)
        if(op.version && op.version!==begin.version)throw Error('多个编辑窗口的版本不一致，请重新打开文稿')
        op.version=begin.version
      }
      exec.signal?.throwIfAborted()
      if(!reads.has(session))reads.set(session,new Map())
      const prior=reads.get(session)
      let changed=false
      if(!reading)for(const [file,op] of batch){
        if(op.version && ((guarded && !prior.has(file)) || (prior.has(file) && prior.get(file)!==op.version) ||
           (await ctx.fs.stat(op.target,exec.signal)).version!==op.version)){
          changed=true
          break
        }
      }
      for(const pane of matches){
        const root=pane.book?.root??workspace
        await workspaceRoot(ctx,sid,root,exec.signal,workspace)
        if(!reading)writePolicy(ctx,sid,root,workspace)
      }
      // A path alias can change while the editor flushes its pending input.
      for(const path of names){
        const target=await ctx.fs.resolve(path,{cwd,signal:exec.signal})
        if(resolvedPaths.get(path)!==key(target))throw Error('原生工具的文件目标已变化，请重新读取')
      }
      operations.set(token,batch)
      const result=changed ? {isError:true} : await next()
      const patch=exec.name==='apply_patch' && result.value
      const partial=patch?.phase==='commit' && (patch.cancelled || patch.operations.some(item=>item.status!=='completed'))
      const stale=!!(!reading && !partial && ![...batch.values()].some(op=>op.observed) && result.isError &&
        (changed || [...batch.values()].some(op=>op.refused) || refused.has(result.error?.info?.code)))
      await end(!!(partial||result.isError),stale)
      if(stale){
        retry=true
        throw Error('读取后文稿已变化或原文未匹配，未写入。Use read to reread the current file now and continue the requested edit in this turn. Preserve user changes.')
      }
      if(result.isError || partial)onFailure(session)
      else for(const [file,op] of batch){
        if(reading && (op.observed?.version || !guarded))prior.set(file,op.observed?.version??op.version)
        else prior.delete(file)
      }
      return result
    } catch(e) {
      if(!retry)onFailure(session)
      if(begun.length)await end(true)
      throw e
    } finally {
      operations.delete(token)
      for(const file of batch.keys())locks.delete(file)
    }
  }
}
