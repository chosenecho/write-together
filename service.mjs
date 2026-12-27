import {serialize,deserialize} from 'node:v8'
import {promisify} from 'node:util'
import {zstdCompress,zstdDecompressSync} from 'node:zlib'
import {hash,randomUUID} from 'node:crypto'
import {mkdir,readFile,unlink,writeFile} from 'node:fs/promises'
import {join,basename,isAbsolute} from 'node:path'
import {tmpdir} from 'node:os'
import {createEditor,untitled} from './editor.mjs'
import {document,namedPath,renameFile,workspaceRoot,workspaceRoots,workspaceScope,location} from './files.mjs'

// Keep one copy of a revision shared by successive full replacements.
const compress=promisify(zstdCompress)
const discard=file=>file && unlink(file).catch(()=>{})
async function packHistory({history,cursor,blockedTurn}){
  const ids=new Map()
  function intern(text){
    if(!ids.has(text))ids.set(text,ids.size)
    return ids.get(text)
  }
  const steps=history.map(({turnId,writes})=>({turnId,writes:writes.map(edits=>
    edits.map(({start,before,after})=>[start,intern(before),intern(after)]))}))
  return compress(serialize({steps,cursor,blockedTurn,texts:[...ids.keys()]}))
}
function unpackHistory(data){
  const {steps,cursor,blockedTurn,texts}=deserialize(zstdDecompressSync(data))
  const history=steps.map(({turnId,writes})=>({turnId,writes:writes.map(edits=>
    edits.map(([start,a,b])=>({start,before:texts[a],after:texts[b]})))}))
  return {history,cursor,blockedTurn}
}

// Match workspace names before basenames. Keep same-title matches together
// so a duplicate can never be resolved by whichever tab happens to be focused.
function resolveAssignment(documents,a){
  const open=documents.filter(d=>!d.hidden)
  const names=new Map()
  for(const d of open){
    const path=d.path.replaceAll('\\','/')
    for(const name of [path,path.split('/').pop(),...(d.root?[basename(d.root)+'/'+path,join(d.root,path).replaceAll('\\','/')]:[])]){
      for(const alias of [name,name.replace(/\.(md|txt)$/i,'')]){
        if(!alias)continue
        if(!names.has(alias))names.set(alias,new Set())
        names.get(alias).add(d.id)
      }
    }
  }
  const text=a.text.replaceAll('\\','/')
  const editing=/(修改|改写|只改|润色|改成|改为|改一下|补充|追加|加上|另加|换成|替换|重写|改动|撤销|重做|关闭|续写|编辑|删掉|删除|改|edit|revise|rewrite|append|undo|redo)/i
  const reference=/(参考|借鉴|模仿|参照|对照|reference)/i
  const compare=/(比较|对比|compare)/i.test(text)
  const readOnly=/(只讨论|只比较|只对比|不要改稿|do not edit)/i.test(text)||compare&&!editing.test(text)
    ||/(?:^|[，。；,;\s])(?:请)?不(?:要)?(?:修改|改动)(?:原文|文稿|文件)?(?:[。！!\s]|$)/.test(text)
  const targets=new Set(),sources=new Set(),used=[]
  let unclear=a.ambiguous
  for(const [alias,ids] of [...names].sort(([x],[y])=>y.length-x.length)){
    let pos=-1
    while((pos=text.indexOf(alias,pos+1))>=0){
      const end=pos+alias.length
      if(used.some(([l,r])=>pos<r&&end>l))continue
      const before=text.slice(0,pos),after=text.slice(end)
      const prefix=before.split(/[，。；,;\n]/).pop().replace(/[《「“"\s]+$/u,'')
      const suffix=after.replace(/^[》」”"\s]+/u,'')
      const quoted=/[《「“"]$/.test(before)&&/^[》」”"]/.test(after)
      const direct=/(?:改|修改|改写|润色|编辑|撤销|重做|关闭|续写|重写|只在|把|将|给|在|edit|revise|append to)(?:一下|一篇)?$/iu.test(prefix)
      if(!quoted&&!direct&&!/\.(md|txt)$/i.test(alias)&&!alias.includes('/'))continue
      if(!quoted&&/[\w./-]/.test(before.at(-1)??'')&&/^[\w.]/.test(alias))continue
      if(!quoted&&/^[\w./-]/.test(after)&&/[\w.]$/.test(alias))continue
      used.push([pos,end])
      const source=reference.test(prefix)&&!direct||/^(?:作|当)为?参考/.test(suffix)||/不(?:要)?(?:修改|改动|改)$/.test(prefix)
      if(!source&&!editing.test(text)&&!direct)continue
      if(!source&&ids.size>1)unclear=true
      for(const id of ids)(source?sources:targets).add(id)
    }
  }
  const quoted=new Set(a.quotes.map(q=>q.id))
  const passage=/(这段|这句|选中|引用|this (selection|passage))/i.test(text)&&!reference.test(text)
  if(!targets.size&&quoted.size&&passage&&editing.test(text)){
    if(quoted.size>1)unclear=true
    else targets.add([...quoted][0])
  }
  const fallback=a.id===undefined&&open.length===1?open[0].id:a.id
  const single=targets.size===1?[...targets][0]:undefined
  const id=single??a.current??fallback
  if(!targets.size&&sources.has(id)&&!readOnly)unclear=true
  if(!targets.size&&quoted.size>1&&!readOnly&&!reference.test(text))unclear=true
  return {target:unclear||targets.size>1?null:id,targets,sources,unclear,readOnly}
}

const namingPrompt='请为文稿起一个具体名称，不要使用“未命名”。无法确定名称时请询问用户。'
const nameRequired=()=>({success:false,saved:false,needs_name:true,error:namingPrompt})
const blocked='输入尚未同步，已暂停相关读写'
const stale=()=>Object.assign(Error('文件已存在或版本已变化，未覆盖。请核对草稿。'),{code:'FS_STALE_VERSION'})
const visible=b=>{
  const panes=[...b.views.values()].filter(v=>v.visible && v.revision===b.revision)
  return panes.length===1?panes[0]:undefined
}
function serial(b,fn){
  b.operations++
  const result=b.tail.then(fn).finally(()=>{b.operations--})
  b.tail=result.catch(()=>{})
  return result
}

export class Manuscripts {
  instance=randomUUID()
  books=new Map()
  // Keep the original session row intact for clients without document addressing.
  // Explicit document rows live in the same domain but never substitute for a DSH session ID.
  opening=new Map()
  documentPrefix(sid){return 'doc:'+JSON.stringify(sid)+':'}
  recordKey(sid,documentId){
    if(documentId===undefined)return sid
    if(typeof documentId!=='string'||!/^[0-9a-f-]{36}$/.test(documentId))throw Error('无效文稿标识')
    return this.documentPrefix(sid)+documentId
  }
  async openDocument(sid,path,expectedRoot){
    const {roots,anchor}=await workspaceScope(this.ctx,sid)
    if(!roots.includes(anchor)&&expectedRoot===undefined&&!isAbsolute(path??''))throw Error('请明确工作区目录 root')
    const selected=location(roots,expectedRoot,path,expectedRoot!==undefined||isAbsolute(path??''))
    const root=selected.root
    path=selected.path
    if(typeof path!=='string'||!path)throw Error('文稿路径无效')
    // Validate the caller's path before coalescing aliases or accessing persisted drafts.
    const key=await this.target(root,path), slot=JSON.stringify([sid,root,key])
    const disk=await document(this.ctx,{sessionId:sid,anchor,expectedRoot:root,expectedKey:key,action:'read',path})
    if(this.opening.has(slot))return this.opening.get(slot)
    const work=this.bindDocument(sid,root,path,key,disk.version,anchor)
    this.opening.set(slot,work)
    try{return await work}finally{this.opening.delete(slot)}
  }
  async bindDocument(sid,root,path,key,version,anchor){
    // 0.4.0 can have an uncommitted recovery candidate for the same file.
    // Reuse that live slot (documentId omitted) instead of forking a clean disk copy.
    const prefix=this.documentPrefix(sid)
    for(const [record,row] of this.table.entries()){
      if(record!==sid&&!record.startsWith(prefix))continue
      if(row.root!==root||!row.pending||!['rename','initial'].includes(row.operation))continue
      if(await this.target(root,row.pending)!==key)continue
      const b=await this.load(sid,record===sid?undefined:record.slice(prefix.length))
      if(b.key===key)return this.frame(b)
    }
    const primary=this.table.get(sid)
    if(primary?.root===root && primary.path && await this.target(root,primary.path)===key){
      const b=await this.load(sid)
      if(b.key!==key)throw stale()
      return this.frame(b)
    }
    for(const record of this.table.keys()){
      if(!record.startsWith(prefix))continue
      const row=this.table.get(record)
      if(row?.root!==root||!row.path||row.fresh)continue
      if(row.path!==path){
        // A missing unrelated file must not keep other manuscripts from opening.
        const target=await this.target(root,row.path).catch(e=>{
          if(e.code!=='FS_NOT_FOUND')throw e
        })
        if(target!==key)continue
      }
      const b=await this.load(sid,record.slice(prefix.length))
      if(b.key!==key)throw stale()
      return this.frame(b)
    }
    await this.scope(sid,root,anchor)
    const documentId=randomUUID(), record=this.recordKey(sid,documentId)
    await this.table.put(record,{root,anchor,path,version,revision:randomUUID(),hidden:false})
    const b=await this.load(sid,documentId)
    if(b.key!==key)throw stale()
    return this.frame(b)
  }
  // Serialize name allocation, including provisional names held by blank pages.
  names=Promise.resolve()
  allocate(fn){
    const result=this.names.then(fn)
    this.names=result.catch(()=>{})
    return result
  }
  async available(root,path,automatic,except){
    const fs=this.ctx.fs
    if(typeof path!=='string'||!/[.](md|txt)$/i.test(path)||path.split(/[\\/]/).includes('..')||
       !fs.contains(await fs.resolve(root),await fs.resolve(path,{cwd:root})))throw Error('请使用工作区内的文稿名称')
    const bare=path.replace(/\.(md|txt)$/i,''),ext=path.slice(bare.length)
    const base=automatic&&except?bare.replace(/ \(\d+\)$/,''):bare
    for(let n=1;n<=10000;n++){
      const candidate=n===1?path:base+' ('+n+')'+ext
      const key=await this.target(root,candidate)
      const exists=await this.ctx.fs.stat(await this.ctx.fs.resolve(candidate,{cwd:root})).catch(e=>{
        if(e.code!=='FS_NOT_FOUND')throw e
      })
      if(exists||this.locks.has(key))continue
      let reserved=false
      for(const [record,row] of this.table.entries()){
        if(row.root===root && row.fresh && record!==except && (!row.hidden||row.draft!==undefined)
           && await this.target(root,row.path)===key){reserved=true;break}
      }
      if(!reserved){
        if(n>1&&!automatic)throw Error('已有同名文稿，可用名称 '+candidate.split('/').pop())
        return candidate
      }
    }
    throw Error('请选择其他名称')
  }
  async blank(sid,a){
    const {roots,anchor}=await workspaceScope(this.ctx,sid)
    if(!roots.includes(anchor)&&a.root===undefined)throw Error('请明确工作区目录 root')
    const {root}=location(roots,a.root)
    const automatic=a.name===undefined
    const path=await this.available(root,namedPath(a.folder??'',a.name??(a.locale==='en'?'Untitled':'未命名'),a.extension??'.md'),automatic)
    location([...new Set([anchor,...roots])],root,path)
    const id=randomUUID()
    await this.table.put(this.recordKey(sid,id),{root,anchor,path,version:'',revision:randomUUID(),hidden:false,fresh:true,automatic,pristine:true})
    return this.frame(await this.load(sid,id))
  }
  async initial(b,proposed){
    const s=b.m.snapshot()
    if(b.unconfirmed)throw Error('请先核对首次保存结果 '+b.unconfirmed)
    if(untitled(proposed??s.path))throw Error(namingPrompt)
    const path=await this.available(b.root,proposed??s.path,false,b.record)
    const text=s.bom+s.text.replace(/\n/g,s.eol)
    b.operation='initial'
    b.intentHash=hash('sha256',text)
    await this.persist(b,path)
    let saved
    try{saved=await this.createVerified(b,path,text)}
    catch(e){
      b.review=true
      if(!b.unconfirmed){b.operation=undefined;b.pendingRoot=undefined}
      await this.persist(b)
      throw e
    }
    b.m.set({...saved,path,dirty:false,fresh:false,error:false,saveError:null,status:'已保存'})
    b.operation=undefined
    b.key=await this.target(b.root,path)
  }
  async createVerified(b,path,text){
    const data={sessionId:b.sid,path,signal:b.signal,anchor:b.anchor,expectedRoot:b.root}
    await this.scope(b.sid,b.root,b.anchor)
    if(typeof path!=='string'||!/[.](md|txt)$/i.test(path)||path.split(/[\\/]/).includes('..')||
      !this.ctx.fs.contains(await this.ctx.fs.resolve(b.root),await this.ctx.fs.resolve(path,{cwd:b.root})))throw Error('文稿路径无效')
    data.expectedKey=await this.target(b.root,path)
    this.checkTarget(b,data.expectedKey)
    try{
      const result=await document(this.ctx,{...data,action:'create',text})
      const disk=await document(this.ctx,{...data,action:'read'})
      if(result.version!==disk.version||text!==disk.text)throw stale()
      return result
    }catch(e){
      if(e.code==='FS_ALREADY_EXISTS')throw Error('文件已存在，请选择其他名称')
      if(e.code==='WRITING_READ_ONLY')throw e
      const target=await this.ctx.fs.resolve(path,{cwd:b.root})
      const exists=await this.ctx.fs.stat(target).catch(e=>e.code!=='FS_NOT_FOUND')
      if(exists)b.unconfirmed=path
      throw Error(exists?'保存结果待核对 '+path:'保存失败，请检查文件名、权限和大小')
    }
  }
  async fileAction(b,a){
    const {m}=b,s=m.snapshot(),rename=a.action==='rename'
    if(!s.path||b.unconfirmed)throw Error('请先核对文件 '+(b.unconfirmed??''))
    const parts=s.path.replaceAll('\\','/').split('/'),leaf=parts.pop()
    const ext=s.fresh&&a.extension?a.extension:leaf.match(/\.(md|txt)$/i)[0]
    const folder=parts.join('/')
    const targetRoot=a.root===undefined?b.root:await this.scope(b.sid,a.root,b.anchor)
    if(rename&&(targetRoot!==b.root||a.destination!==undefined))throw Error('仅支持同目录重命名')
    if(rename && (s.nativeConflict||b.review&&!s.fresh))throw Error('请先核对冲突')
    const detached=!rename&&a.root!==undefined&&targetRoot!==b.root&&!(await workspaceRoots(this.ctx,b.sid)).includes(b.root)
    if(!rename&&s.fresh&&(!detached||!s.dirty))throw Error('请先保存新稿')
    if(rename && s.dirty&&!s.fresh&&!await m.save())throw Error(m.snapshot().status)
    const current=m.snapshot()
    const filename=namedPath('',a.name??(leaf.slice(0,-ext.length)+(a.locale==='en'?'-copy':'-副本')),ext)
    const path=a.destination??(a.folder!==undefined&&(!rename||s.fresh)?namedPath(a.folder,filename,ext):
      (folder&&!detached?folder+'/':'')+filename)
    if(rename&&untitled(path))throw Error(namingPrompt)
    if(rename && path===s.path)return {}
    if(rename && path.toLowerCase()===s.path.toLowerCase())throw Error('请勿只修改字母大小写')
    if(!rename)location([...new Set([b.anchor,...await workspaceRoots(this.ctx,b.sid)])],targetRoot,path)
    const dest=await this.available(targetRoot,path,!a.destination&&!rename&&a.name===undefined,b.record)
    if(s.fresh&&!detached){
      b.automatic=false
      m.set({path:dest,status:'尚未创建文件 · '+dest})
      return {}
    }
    this.checkTarget(b,b.key)
    if(this.locks.has(b.key))throw Error('文件正在使用')
    const key=b.key??b.record
    this.locks.set(key,b)
    try{
      b.operation=a.action
      const original=detached?s:await document(this.ctx,{sessionId:b.sid,anchor:b.anchor,expectedRoot:b.root,expectedKey:b.key,action:'read',path:s.path})
      if((a.diskVersion!==undefined&&original.version!==a.diskVersion)||(original.version!==current.version&&!s.nativeConflict))throw stale()
      const raw=!rename&&(detached||s.dirty)?s.bom+s.text.replace(/\n/g,s.eol):original.text
      b.intentHash=hash('sha256',raw)
      b.pendingRoot=targetRoot
      await this.persist(b,dest)
      if(rename){
        const peers=[...this.active.values()].map(p=>p.book).filter(p=>p!==b&&p.key===key)
        if(peers.some(p=>p.root!==b.root || p.operations||p.pending.size||p.m.snapshot().dirty||p.m.snapshot().version!==current.version))
          throw Error('其他窗口尚未同步，请核对后再改名')
        const saved=await renameFile(this.ctx,b.sid,s.path,dest,current.version,b.root,key,await this.target(b.root,dest),b.anchor)
        b.previous=s.path
        b.key=await this.target(b.root,dest)
        m.set({...saved,path:dest,status:'已重命名',error:false})
        for(const peer of peers){
          const draft=peer.m.snapshot()
          if(peer.key!==key||draft.dirty||draft.version!==current.version||peer.pending.size)continue
          peer.previous=draft.path
          peer.key=b.key
          peer.revision=randomUUID()
          peer.m.set({...saved,path:dest,status:'已重命名',error:false})
          try{await this.persist(peer)}catch{peer.m.set({error:true,status:'新位置待核对 '+dest})}
          this.publish(peer)
        }
      }else{
        const target={sid:b.sid,signal:b.signal,root:targetRoot,anchor:b.anchor}
        try{await this.createVerified(target,dest,raw)}
        catch(e){b.unconfirmed=target.unconfirmed;throw e}
        b.unconfirmed=dest
        const copy=await this.openDocument(b.sid,dest,targetRoot)
        if(s.dirty&&!detached){
          m.set({dirty:false,version:undefined,nativeConflict:false})
          if(await m.refresh()===false){m.set(s);throw Error('原稿待核对，副本已保存 '+dest)}
        }
        b.unconfirmed=undefined
        m.set({status:'已另存为 '+dest,error:false})
        return {copyId:copy.documentId??'legacy',destination:dest}
      }
    }catch(e){
      if(rename && await this.ctx.fs.stat(await this.ctx.fs.resolve(dest,{cwd:b.root})).catch(err=>err.code!=='FS_NOT_FOUND'))b.unconfirmed=dest
      throw e
    }finally{
      this.locks.delete(key)
      if(!b.unconfirmed){b.operation=undefined;b.pendingRoot=undefined}
    }
    return {}
  }
  cold=new Map()
  packing=Promise.resolve()
  submissions=new Map()
  admissions=new Map()
  async admission(sid){
    const turn=this.turns.get(sid)
    const rpc=turn?.messages.at(-1)?.rpc??this.messages.get(sid)?.rpc
    if(!rpc)return
    const key=JSON.stringify([sid,rpc])
    if(this.submissions.has(key))return
    if(!this.admissions.has(key)){
      let release
      const done=new Promise(resolve=>{
        const timeout=setTimeout(resolve,900)
        release=()=>{clearTimeout(timeout);resolve()}
      }).finally(()=>this.admissions.delete(key))
      this.admissions.set(key,{done,release})
    }
    await this.admissions.get(key).done
  }
  messages=new Map()
  toolCalls=new Map()
  message(sid,data){
    const rpc=data?.source?.rpcId
    // Harness also emits user-role reminders without an originating submission.
    if(!rpc)return
    const text=Array.isArray(data?.content)?data.content.map(c=>c.text??'').join('\n'):String(data?.content??'')
    const quotes=[...text.matchAll(/\[(?:写作引用|Writing quote) ([a-f\d-]{36}|legacy) ([^\s]+) (\d+)-(\d+)\]/g)]
      .map(([,id,revision,start,end])=>({id,revision,start:+start,end:+end}))
    const message={rpc,quotes,text:text.split('\n').filter(l=>!l.startsWith('>')).join('\n').slice(-4096)}
    const turn=this.turns.get(sid)
    if(turn){turn.messages.push(message);delete turn.current}
    else this.messages.set(sid,message)
  }
  assignment(sid){
    const turn=this.turns.get(sid)
    const messages=turn?.messages??[this.messages.get(sid)].filter(Boolean)
    const items=messages.map(msg=>this.submissions.get(JSON.stringify([sid,msg.rpc])))
    const latest=messages.at(-1),target=items.at(-1)
    const distinct=new Set(items.map(item=>item?.id))
    return {...target,ambiguous:distinct.size>1,quotes:latest?.quotes??[],text:latest?.text??'',current:turn?.current}
  }
  documentId(id){return !id||id==='legacy'?undefined:id}
  async route(sid,args,options){
    const key=options.id&&JSON.stringify([sid,options.id])
    if(key&&this.toolCalls.has(key))return this.toolCalls.get(key)
    const work=this.routeOnce(sid,args,options)
    if(key){
      this.toolCalls.set(key,work)
      if(this.toolCalls.size>128)this.toolCalls.delete(this.toolCalls.keys().next().value)
    }
    return work
  }
  async routeOnce(sid,args,options){
    await this.admission(sid)
    const {roots,anchor}=await workspaceScope(this.ctx,sid)
    const selecting=['create','open','copy'].includes(args.action)
    if(!selecting&&args.root!==undefined)throw Error('当前操作沿用文稿所在工作区')
    const {root:routeRoot,path}=selecting&&(args.path||args.root!==undefined)
      ?location(roots,args.root,args.path,args.action==='open'&&(args.root!==undefined||isAbsolute(args.path??''))):{root:anchor,path:args.path}
    const {action,text=action==='create'?'':undefined,document_id:specified}=args
    // A removed directory may still have recoverable drafts in this session.
    // Its former label must not become a new relative subfolder of the remaining root.
    if(selecting&&!roots.includes(anchor)&&args.root===undefined&&!isAbsolute(args.path??''))throw Error('请明确工作区目录 root')
    if((action==='create'||action==='copy')&&typeof path==='string'){
      const parts=path.split(/[\\/]/).filter(p=>p&&p!=='.')
      if(parts.length>1){
        const prefix=this.documentPrefix(sid)
        for(const [record,row] of this.table.entries()){
          if(record!==sid&&!record.startsWith(prefix))continue
          if(row.root&&!roots.includes(row.root)&&basename(row.root).toLowerCase()===parts[0].toLowerCase())
            throw Error('文稿工作区目录已移除，请重新选择目标')
        }
      }
    }
    args={...args,path,text}
    const {documents}=await this.request({sessionId:sid,action:'directory'})
    for(const d of documents)d.root??=anchor
    const turn=this.turns.get(sid)
    if(turn?.switched&&action!=='state')throw Error('文稿已关闭或切换，请确认目标')
    const a=this.assignment(sid)
    const {target,targets,unclear,readOnly}=resolveAssignment(documents,a)
    const id=specified??target
    if(specified&&!documents.some(d=>d.id===specified))throw Error('无法确认文稿，请重新选择')
    const change=['undo','redo','copy','close','save'].includes(action)
    if(change&&targets.size&&id&&!targets.has(id))throw Error('请核对修改目标')
    if((change||action==='create')&&(unclear||readOnly))throw Error('请先确认文稿和修改意图')
    const summary=documents.filter(d=>!d.hidden||d.id===id).map(({id,root,path,dirty,fresh})=>({document_id:id,root,path,dirty,fresh}))
    const meta={roots,active_document_id:target??null,
      ...(unclear&&{requires_clarification:true,notice:'无法确定修改哪篇。请直接在对话里用文件名和目录询问并结束本轮，不要继续调用工具。收到下一条消息后再处理。'}),
      documents:summary,references:a.quotes}
    if(action==='state'&&!id&&!documents.length&&!roots.includes(anchor))return {success:true,...meta}
    if(action==='state'&&!id&&documents.length)return {success:true,...meta,status:'请确认目标文稿'}
    if(!id&&(change||action==='reveal')&&documents.length)throw Error('请先明确目标文稿')
    const load=id=>this.load(sid,this.documentId(id))
    const run=(id,params)=>this.execute(sid,{...params,documentId:this.documentId(id)},
      {...options,expectedRoot:documents.find(d=>d.id===id)?.root??anchor})
    const present=async(id,action)=>{
      const b=await load(id)
      if(action==='open')await this.execute(sid,{action:'snapshot',documentId:b.documentId},{client:true})
      await serial(b,async()=>{b.hidden=false;await this.persist(b);this.publish(b)})
      const result=await this.execute(sid,{action:'state',documentId:b.documentId})
      const primary=roots.includes(this.table.get(sid)?.root??anchor)?await this.load(sid):undefined
      const candidates=[...primary?.views.values()??[]].filter(v=>!a.windowId||v.windowId===a.windowId)
      const view=candidates.length===1?candidates[0]:undefined
      let ok=false
      if(view)ok=await this.display(primary,view,action,undefined,undefined,id)
      if(turn)turn.current=id
      return {...result,document_id:id,visible:ok,...(!ok&&{displayFailed:true})}
    }
    if(action==='save'){
      if(!id||id!==target)throw Error('请确认要保存的文稿')
      if(typeof args.name!=='string'||!args.name.trim()||untitled(args.name))return nameRequired()
      if(args.text!==undefined||args.path!==undefined)throw Error('保存只需提供名称，不要传入正文或路径')
      const saved=await run(id,{action:'save',name:args.name,expected:a.revision})
      return {...saved,document_id:id}
    }
    if(action==='create'&&typeof text!=='string')throw Error('正文无效')
    if(action==='create'&&typeof text==='string'){
      const another=/再(?:帮我)?写(?:一|另)|另写|另一篇|另外写|另起|单独(?:新建|写)|新开|another (piece|article|story)|separate (piece|draft|file)/i.test(a.text)||
        (args.separate===true&&!a.pristine)
      if(id&&!another){
        const b=await load(id)
        if((a.pristine||b.pristine)&&b.root===routeRoot){
          if(a.id&&a.id!==id)throw Error('请确认起稿目标')
          if(b.m.snapshot().fresh&&b.automatic&&(!path||untitled(path)))return nameRequired()
          const r=await run(id,{action:'compose',text,path,expected:a.revision})
          if(turn)turn.current=id
          return {...r,document_id:id}
        }
      }
      if(!path||untitled(path))return nameRequired()
      if(documents.length||roots.length>1||routeRoot!==anchor){
        const r=await this.allocate(async()=>{
          await this.createVerified({root:routeRoot,anchor,sid,signal:options.signal},path,text)
          return this.openDocument(sid,path,routeRoot)
        })
        return present(r.documentId??'legacy',action)
      }
    }
    if(action==='open'&&(documents.length||roots.length>1||routeRoot!==anchor)){
      const r=await this.openDocument(sid,path,routeRoot)
      return present(r.documentId??'legacy',action)
    }
    if(action==='copy'&&!id&&roots.length>1)throw Error('请明确副本来源文稿')
    if(action==='copy'&&id){
      if(!path)throw Error('请提供副本名称')
      const r=await run(id,{action:'duplicate',destination:path,root:routeRoot})
      return present(r.copyId,action)
    }
    const result=await run(id,args)
    if(result.success && ['open','create'].includes(action)&&turn)turn.current=id??'legacy'
    return {...result,...(result.path&&{document_id:id??'legacy'}),...(action==='state'&&meta)}
  }
  async prepareNative(sid){
    if(this.has(sid))await this.load(sid).catch(e=>{if(e.code!=='WRITING_ROOT_UNAVAILABLE')throw e})
    const prefix=this.documentPrefix(sid)
    for(const record of this.table.keys()){
      if(!record.startsWith(prefix))continue
      const row=this.table.get(record)
      if(!row.fresh&&(!row.hidden||row.draft!==undefined)&&!this.books.has(record))
        await this.load(sid,record.slice(prefix.length)).catch(()=>{})
    }
  }
  async guard(sid,files){
    await this.admission(sid)
    const a=this.assignment(sid)
    const {documents}=await this.request({sessionId:sid,action:'directory'})
    if(!documents.length)return
    const {target:id,targets,sources,unclear,readOnly}=resolveAssignment(documents,a)
    const multi=documents.filter(d=>!d.hidden).length>1
    for(const file of files){
      const matching=[]
      let oldName=false
      for(const d of documents){
        const row=this.table.get(this.recordKey(sid,this.documentId(d.id)))
        if(row.previous&&await this.target(row.root,row.previous)===file)oldName=true
        if(await this.target(row.root,d.path)===file)matching.push(d)
      }
      if(oldName&&!matching.some(d=>d.id===id))throw Error('文件名已变化，旧请求未写入。请用 state 核对同一 document_id 的新 file_path，重新读取并继续本次修改。')
      if(!matching.length)continue
      const d=matching[0]
      if(a.ambiguous)throw Error('多条消息指向不同文稿，请分别确认')
      if(unclear)throw Error('无法确定修改哪篇，请先确认')
      if(readOnly)throw Error('本次仅讨论或比较，请勿修改文稿')
      if(d.fresh||d.pending)throw Error('请先核对文稿的保存状态')
      if(sources.has(d.id)|| (targets.size?!targets.has(d.id):(multi||a.id===null)&&d.id!==id))
        throw Error('请明确目标文稿，不能改写参考稿')
      if(!targets.size&&a.quotes.length===1&&a.quotes[0].id!==d.id&&!/参考|借鉴|reference/i.test(a.text))
        throw Error('请确认要修改引用来源还是当前稿')
      const source=await this.load(sid,this.documentId(d.id))
      for(const q of a.quotes.filter(q=>q.id===d.id)){
        if(q.revision===source.revision)continue
        const prior=source.quotations?.get(JSON.stringify([q.revision,q.start,q.end]))
        const current=source.m.snapshot().text
        if(!prior||!current.includes(prior)||current.indexOf(prior)!==current.lastIndexOf(prior))
          throw Error('引用位置已变化，请重新选择原文')
      }
    }
  }
  turns=new Map()
  turn(sid,start){
    if(start){
      this.turns.set(sid,{switched:false,messages:[this.messages.get(sid)].filter(Boolean)})
      this.messages.delete(sid)
    }
    else this.turns.delete(sid)
  }
  locks=new Map()
  async target(root,path){
    const file=await this.ctx.fs.resolve(path,{cwd:root})
    return file.targetKey??this.ctx.fs.processPath(file)
  }
  checkTarget(b,key){
    if(this.locks.has(key) && this.locks.get(key)!==b)throw Error('同一文件正在其他会话提交')
    for(const {book} of this.active.values()){
      if(book!==b && book.key===key && (book.pending.size || book.m.snapshot().dirty))throw Error('同一文件还有未同步的输入')
    }
  }
  async waitInput(b,signal){
    if(!b.pending.size || [...b.pending].some(id=>!b.views.has(id)))return
    await new Promise(resolve=>{
      const finish=()=>{
        clearTimeout(timer)
        signal?.removeEventListener('abort',finish)
        b.waiters.delete(finish)
        resolve()
      }
      const timer=setTimeout(finish,5000)
      b.waiters.add(finish)
      signal?.addEventListener('abort',finish,{once:true})
    })
  }
  active=new Map()
  constructor(ctx,table,cacheDir=tmpdir()){this.ctx=ctx;this.table=table;this.cacheDir=cacheDir}
  has(sid){return this.books.has(sid)||!!this.table.get(sid)}
  async scope(sid,root,anchor){
    if(this.closed || typeof sid!=='string'||!sid)throw Error('会话不可用')
    return workspaceRoot(this.ctx,sid,root,undefined,anchor)
  }
  // Release quiet sessions without dropping live input, a turn or an in-flight operation.
  idle(b){
    clearTimeout(b.idle)
    if(this.closed || b.views.size)return
    const timer=b.idle=setTimeout(()=>{
      if(b.idle!==timer)return
      const s=b.m.snapshot()
      if(!s.canUndo && !s.canRedo)this.hibernate(b)
      else this.packing=this.packing.then(()=>this.hibernate(b,timer)).catch(()=>this.idle(b))
    },60000)
    timer.unref?.()
  }
  async hibernate(b,timer=b.idle){
    const s=b.m.snapshot()
    const changed=()=>this.closed || b.idle!==timer || b.views.size || b.pending.size ||
      b.m.snapshot()!==s || s.dirty || s.nativeConflict || s.saveError
    if(changed())return
    const busy=()=>b.operations || this.turns.has(b.sid) || b.waiters.size || this.locks.get(b.key)===b || s.busy
    if(busy()){this.idle(b);return}
    let file,digest
    if(s.canUndo || s.canRedo){
      const data=await packHistory(b.m.historyState())
      digest=hash('sha256',data)
      await mkdir(this.cacheDir,{recursive:true,mode:0o700})
      file=join(this.cacheDir,randomUUID()+'.bin')
      try{await writeFile(file,data,{flag:'wx',mode:0o600})}
      catch(e){if(e.code!=='EEXIST')await discard(file);throw e}
      // A subscriber or edit may have arrived while writing. Publish only a complete, current file.
      if(changed() || busy()){
        if(!changed())this.idle(b)
        await discard(file)
        return
      }
    }
    const resume=b.resume===b.m.epoch()
    if(file || resume)this.cold.set(b.record,{file,digest,resume,root:b.root,key:b.key,path:s.path,version:s.version})
    clearTimeout(b.fallback)
    this.active.delete(b.record)
    this.books.delete(b.record)
  }
  // Only the session binding authorizes access to its journal. File operations
  // still require current membership, including when the anchor itself is gone.
  async journalScope(sid,root,anchor){
    const scope=await workspaceScope(this.ctx,sid)
    if(this.closed||scope.anchor!==anchor)throw Error('文稿工作区已切换')
    return scope.roots.includes(root)
  }
  async load(sid,documentId,recovery=false){
    const record=this.recordKey(sid,documentId)
    const row=this.table.get(record)
    const detached=recovery&&row?.path&&(row.draft!==undefined||this.books.has(record))&&
      !await this.journalScope(sid,row.root,row.anchor??row.root)
    const root=detached?row.root:await this.scope(sid,row?.root,row?.anchor??row?.root)
    if(!this.books.has(record)){
      const init=this.initialize(sid,root,record,documentId,detached)
      this.books.set(record,init)
      init.catch(()=>this.books.delete(record))
    }
    const b=await this.books.get(record)
    this.idle(b)
    if(b.root!==root||b.anchor!==(row?.anchor??root))throw Error('工作区已切换')
    if(!detached&&row?.path&&!row.fresh&&!b.key)b.key=await this.target(root,row.path)
    return b
  }
  async initialize(sid,root,record,documentId,detached){
    let row=this.table.get(record)
    if(documentId && !row)throw Error('文稿不属于当前会话')
    if(row && row.root!==root)throw Error('原稿工作区已变更')
    const anchor=row?.anchor??root
    if(!detached&&row?.pending&&row.intentHash&&['initial','rename','duplicate'].includes(row.operation)){
      // Never replay a destructive step after interruption. Rebind only with
      // matching bytes and a confirmed missing source for completed renames.
      const read=path=>document(this.ctx,{sessionId:sid,anchor,expectedRoot:root,action:'read',path}).catch(()=>null)
      const pendingRoot=row.pendingRoot??root
      const destination=pendingRoot===root?await read(row.pending):null
      await this.scope(sid,root,anchor)
      const absent=async path=>{
        const file=await this.ctx.fs.resolve(path,{cwd:root})
        return this.ctx.fs.stat(file).then(()=>false,e=>e.code==='FS_NOT_FOUND')
      }
      if(destination&&hash('sha256',destination.text)===row.intentHash&&
          (row.operation==='initial'||row.operation==='rename'&&await absent(row.path))){
        row={...row,path:row.pending,version:destination.version,fresh:false,revision:randomUUID(),
          previous:row.operation==='rename'?row.path:row.previous,pristine:false,
          operation:undefined,pending:undefined,draft:row.draft===destination.text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n')?undefined:row.draft,intentHash:undefined,intentId:undefined}
        await this.table.put(record,row)
      }else if(pendingRoot===root&&!destination&&await absent(row.pending)){
        row={...row,pending:undefined,operation:undefined}
        await this.table.put(record,row)
      }
    }
    const b={sid,root,anchor,pendingRoot:row?.pendingRoot,record,documentId,operations:0,revision:row?.revision??randomUUID(),generation:randomUUID(),seq:0,
      views:new Map(),waiters:new Set(),pending:new Set(),receipts:new Map(),tail:Promise.resolve(),hidden:!!row?.hidden}
    b.m=createEditor(sid,{crypto,setTimeout,clearTimeout,host:true,request:async data=>{
      await this.scope(sid,root,anchor)
      const write=['create','save'].includes(data.action)
      const key=write && await this.target(root,data.path)
      if(write){
        if(data.action==='save' && b.key && b.key!==key)throw stale()
        this.checkTarget(b,key)
        b.signal?.throwIfAborted()
        if(b.pending.size)throw Error(blocked)
        await this.persist(b,data.path)
        b.signal?.throwIfAborted()
      }
      try{
        if(write)this.checkTarget(b,key)
        const result=await document(this.ctx,{...data,signal:b.signal,anchor,expectedRoot:root,
          expectedKey:write?key:data.path===b.m.snapshot().path?b.key:undefined})
        if(write){
          const disk=await document(this.ctx,{sessionId:sid,anchor,expectedRoot:root,expectedKey:key,action:'read',path:data.path})
          if(disk.version!==result.version||disk.text!==data.text)throw Error('保存结果待核对')
        }
        return result
      }catch(e){
        if(e.code==='FS_STALE_VERSION')throw stale()
        if(e.code==='WRITING_READ_ONLY'||e.code==='WRITING_ROOT_UNAVAILABLE')throw e
        if(e.code==='FS_ALREADY_EXISTS')throw Error('文件已存在或版本已变化，未覆盖。请另选新文件名。')
        throw Error(write?'保存结果待核对，请检查文件、权限和大小（最多 1 MiB）':'无法读取工作区文稿')
      }
    }})
    b.automatic=row?.automatic
    b.pristine=!!row?.pristine
    b.operation=row?.operation
    b.intentHash=row?.intentHash
    b.intentId=row?.intentId
    b.previous=row?.previous
    if(detached){
      b.review=true
      b.unconfirmed=row.pending
      b.key=row.targetKey
      b.m.set({path:row.path,workspaceId:root,filePath:row.filePath??(row.fresh?'draft:'+documentId:join(root,row.path)),
        fresh:!!row.fresh,text:row.draft,dirty:true,version:row.version,bom:row.bom??'',eol:row.eol??'\n',
        nativeConflict:!row.fresh,error:true,status:'原目录不可用'})
    }else if(row?.fresh){
      b.unconfirmed=row.pending
      b.review=row.draft!==undefined||!!row.pending
      b.m.set({path:row.path,workspaceId:root,filePath:'draft:'+documentId,fresh:true,text:row.draft??'',
        dirty:row.draft!==undefined,version:'',bom:'',eol:'\n',error:!!row.pending,
        status:row.pending?'首次保存结果待核对 '+row.pending:b.review?'已恢复草稿，尚未保存':'尚未创建文件 · '+row.path})
    }else if(row?.path){
      b.key=await this.target(root,row.path)
      if(!await b.m.open('read',row.path))throw Error('无法恢复当前稿，请核对磁盘文件')
      const disk=b.m.snapshot()
      if(row.draft!==undefined && row.draft!==disk.text){
        b.m.manual(row.draft)
        b.review=true
        const conflict=row.version!==disk.version
        b.m.set({nativeConflict:conflict,error:conflict,status:conflict?'磁盘版本已变化，请核对草稿':'已恢复草稿，尚未保存'})
      }
      if(row.pending===row.path&&!row.operation&&row.draft===disk.text&&row.version!==disk.version&&
          row.targetKey===b.key&&row.bom===disk.bom&&row.eol===disk.eol){
        // A lost replace receipt must never trigger a second write.
        b.revision=randomUUID()
        await this.persist(b)
        row=this.table.get(record)
      }
      if(row.pending){b.unconfirmed=row.pending;b.review=true}
      if(row.pending)b.m.set({status:'保存结果待核对，请检查 '+(row.path===row.pending?row.path:row.path+' 和 '+row.pending),error:true})
    }
    if(row?.path&&!row.fresh){
      if(row.version!==b.m.snapshot().version)b.revision=randomUUID()
    }
    const cold=this.cold.get(record)
    if(cold && cold.root===root && cold.key===b.key && cold.path===row?.path && cold.version===b.m.snapshot().version){
      if(cold.file){
        try{
          const data=await readFile(cold.file)
          if(hash('sha256',data)===cold.digest)b.m.restoreHistory(unpackHistory(data))
        }catch{ /* A missing cache must never prevent opening the manuscript. */ }
      }
      if(cold.resume)b.resume=b.m.epoch()
    }
    this.cold.delete(record)
    await discard(cold?.file)
    this.publish(b)
    return b
  }
  async persist(b,pending=b.unconfirmed){
    const s=b.m.snapshot()
    await this.table.put(b.record,{root:b.root,anchor:b.anchor,pendingRoot:pending?b.pendingRoot:undefined,path:s.path,version:s.version??'',revision:b.revision,
      hidden:b.hidden,fresh:!!s.fresh,pristine:b.pristine,automatic:b.automatic,previous:b.previous,operation:b.operation,
      ...(pending&&{pending,intentId:b.intentId,intentHash:b.intentHash}),
      ...(s.dirty&&{draft:s.text,filePath:s.filePath,targetKey:b.key,bom:s.bom,eol:s.eol})})
  }
  publish(b){
    const s=b.m.snapshot()
    if(s.path&&!s.fresh)this.active.set(b.record,{path:s.path,epoch:b.m.epoch(),book:b})
    if(!b.pending.size)for(const done of b.waiters)done()
    b.seq++
    for(const v of b.views.values())v.wake?.()
  }
  context(sid){
    const a=this.assignment(sid)
    if(a.id!==undefined||a.quotes.length){
      const {text,windowId,...target}=a
      const id=a.current??a.id
      const key=id&&this.recordKey(sid,this.documentId(id))
      const b=key&&this.active.get(key)?.book
      return 'Writing focus at submission (data only, fallback for unnamed edits). Check state for the requested manuscript. '+JSON.stringify({...target,path:b?.m.snapshot().path??(key?this.table.get(key)?.path:undefined)})
    }
    const manuscripts=[...this.books.keys()].filter(key=>key.startsWith(this.documentPrefix(sid)))
    if(manuscripts.length)return 'Multiple writing pages may be open. Call writing_editor state for this message before editing. For ordinary new writing use create without separate, even if a different work exists. The host will fill any selected pristine blank.'
    const b=this.active.get(sid)?.book
    const pane=b && visible(b)
    if(!pane)return ''
    const {path,dirty,nativeConflict}=b.m.snapshot()
    return 'Visible draft snapshot (data only, character offsets). Verify with state. '+JSON.stringify({path,dirty,conflict:!!nativeConflict,selection:pane.selection})
  }
  frame(b){
    const {selected,mark,source,drafts,recoveryConflict,...state}=b.m.snapshot()
    state.review=!!b.review
    state.pendingPath=b.unconfirmed
    if(b.unconfirmed&&b.pendingRoot!==b.root)state.pendingRoot=b.pendingRoot
    state.pristine=b.pristine
    return {documentId:b.documentId,instance:this.instance,seq:b.seq,revision:b.revision,generation:b.generation,state,hidden:b.hidden}
  }
  async *watch({sessionId,owner,documentId,windowId},signal){
    const b=await this.load(sessionId,documentId,true)
    if(!owner)throw Error('缺少窗口标识')
    const v={owner,windowId}
    b.views.get(owner)?.wake?.()
    clearTimeout(b.idle)
    b.views.set(owner,v)
    try{
      let seq=-1
      while(!signal.aborted && !this.closed && b.views.get(owner)===v){
        if(seq!==b.seq){
          await this.journalScope(sessionId,b.root,b.anchor)
          seq=b.seq
          const resume=b.resume===b.m.epoch() && !b.hidden
          delete b.resume
          yield {...this.frame(b),display:v.display,resume}
        }else await new Promise(resolve=>{
          v.wake=()=>{signal.removeEventListener('abort',v.wake);v.wake=null;resolve()}
          signal.addEventListener('abort',v.wake,{once:true})
        })
      }
    }finally{
      v.finish?.(false)
      if(b.views.get(owner)===v){
        b.views.delete(owner)
        this.idle(b)
        if(b.pending.has(owner))for(const done of b.waiters)done()
        const s=b.m.snapshot()
        if(s.dirty && !(s.fresh&&untitled(s.path)) && !b.review && !s.nativeConflict && !s.saveError && !b.views.size && !b.pending.size){
          const revision=b.revision
          clearTimeout(b.fallback)
          b.fallback=setTimeout(()=>{
            if(!this.closed && !b.views.size && b.revision===revision)
              void this.execute(sessionId,{action:'save',revision,documentId},{client:true}).catch(()=>{})
          },600)
          b.fallback.unref?.()
        }
      }
    }
  }
  async request(a){
    const {sessionId:sid,action,owner,revision}=a
    if(action==='submitted'){
      if(!a.rpcId||typeof a.rpcId!=='string')throw Error('缺少消息标识')
      const key=JSON.stringify([sid,a.rpcId])
      if(!this.submissions.has(key)){
        const id=a.targetId||null
        if(id)this.recordKey(sid,this.documentId(id))
        this.submissions.set(key,{id,pristine:!!a.pristine,revision:a.sentRevision,windowId:a.windowId})
        this.admissions.get(key)?.release()
        if(this.submissions.size>256)this.submissions.delete(this.submissions.keys().next().value)
      }
      return {}
    }
    if(action==='changes'){
      const {roots,anchor}=await workspaceScope(this.ctx,sid),changes=[]
      for(const {book:b} of this.active.values()){
        if(b.sid!==sid||b.anchor!==anchor||!roots.includes(b.root))continue
        const {history,cursor}=b.m.historyState()
        history.forEach(({turnId,writes},i)=>{
          if(!turnId?.startsWith(sid+':'))return
          changes.push({id:b.documentId??'legacy',path:b.m.snapshot().path,turnId,undone:i>=cursor,edits:writes.flat()})
        })
      }
      return {changes}
    }
    if(action==='roots')return {roots:await workspaceRoots(this.ctx,sid)}
    if(action==='catalog'){
      const {roots,anchor}=await workspaceScope(this.ctx,sid)
      if(!roots.length&&a.prefer)return {paths:[],directories:[],roots,partial:true}
      const root=a.root===undefined||a.prefer&&!roots.includes(a.root)?roots[0]:location(roots,a.root).root
      const data=await document(this.ctx,{sessionId:sid,action,expectedRoot:root,anchor})
      await this.scope(sid,root,anchor)
      return {...data,roots,root}
    }
    if(action==='newDraft'||action==='rescue'){
      const key=JSON.stringify([action,sid,owner,a.id])
      if(a.id&&this.toolCalls.has(key))return this.toolCalls.get(key)
      const created=this.allocate(async()=>{
        if(action==='newDraft')return this.blank(sid,a)
        const b=await this.load(sid,a.documentId,true)
        const s=b.m.snapshot()
        if(!s.path||typeof a.text!=='string'||s.path!==a.path)throw Error('请重新选择暂存')
        const root=await this.scope(sid,a.root??b.root,b.anchor)
        if(a.revision!==undefined&&a.revision!==b.revision)throw stale()
        const path=await this.available(root,(root===b.root?s.path:basename(s.path)).replace(/(\.[^.]+)$/,'-恢复-'+Date.now()+'$1'),true)
        await this.createVerified({sid,root,anchor:b.anchor},path,s.bom+a.text.replace(/\n/g,s.eol))
        const copy=await this.openDocument(sid,path,root)
        return {documentId:copy.documentId,path}
      })
      if(a.id)this.toolCalls.set(key,created)
      if(this.toolCalls.size>128)this.toolCalls.delete(this.toolCalls.keys().next().value)
      return created
    }
    if(action==='directory'){
      const {roots,anchor}=await workspaceScope(this.ctx,sid),prefix=this.documentPrefix(sid)
      const documents=[],recoveries=[]
      for(const record of this.table.keys()){
        if(record!==sid&&!record.startsWith(prefix))continue
        const row=this.table.get(record)
        if((row.anchor??row.root)!==anchor||!row.path)continue
        if(!roots.includes(row.root)){
          if(row.draft!==undefined)recoveries.push({root:row.root,path:row.path,id:record===sid?'legacy':record.slice(prefix.length)})
          continue
        }
        documents.push({...((roots.length>1||row.root!==anchor)&&{root:row.root}),id:record===sid?'legacy':record.slice(prefix.length),path:row.path,
          fresh:!!row.fresh,hidden:row.hidden,dirty:row.draft!==undefined,pending:row.pending,...(row.fresh&&row.draft&&{preview:row.draft.slice(0,80)})})
      }
      return {documents,...(recoveries.length&&{recoveries})}
    }
    if(action==='openDocument')return this.openDocument(sid,a.path,a.root)
    // Text from a bound live editor can still be journalled after its directory
    // disappears. This path cannot read, create, replace or redirect a file.
    if(action==='edit'&&this.books.has(this.recordKey(sid,a.documentId)))
      return this.execute(sid,a,{client:true,id:a.id,journal:true})
    const recover=['snapshot','view','pending','duplicate','edit'].includes(action)
    const b=await this.load(sid,a.documentId,recover),v=b.views.get(owner)
    if(action==='snapshot'&&!await this.journalScope(sid,b.root,b.anchor))return this.frame(b)
    if(action==='quotation'){
      const text=b.m.snapshot().text
      if(revision!==b.revision||!Number.isSafeInteger(a.start)||!Number.isSafeInteger(a.end)||a.start<0||a.end<=a.start||a.end>text.length)throw stale()
      const quotes=b.quotations??=new Map()
      quotes.set(JSON.stringify([revision,a.start,a.end]),text.slice(a.start,a.end))
      while(quotes.size>24)quotes.delete(quotes.keys().next().value)
      return {}
    }
    if(action==='disk' && a.path===b.m.snapshot().path)return document(this.ctx,{sessionId:sid,anchor:b.anchor,expectedRoot:b.root,expectedKey:b.key,action:'read',path:a.path})
    if(action==='list')return document(this.ctx,{sessionId:sid,anchor:b.anchor,expectedRoot:b.root,action})
    if(action==='view'){
      if(v && revision===b.revision){
        const r=a.selection
        v.selection=Array.isArray(r)&&r.length===2&&r.every(Number.isSafeInteger)&&r[0]>=0&&r[0]<r[1]&&r[1]<=b.m.snapshot().text.length?r:undefined
        Object.assign(v,{visible:a.visible===true,revision,mode:a.mode})
        if(v.visible&&b.hidden){b.hidden=false;await serial(b,()=>this.persist(b))}
      }
      return {}
    }
    if(action==='display'){
      if(v?.display && v.display.id===a.id){
        if(v.display.action==='close'&&a.ok===true)v.visible=false
        v.finish(revision===b.revision && a.ok===true)
      }
      return {}
    }
    if(action==='pending'){
      if(revision!==b.revision)throw stale()
      if(a.value)b.pending.add(owner)
      else {b.pending.delete(owner);if(!b.pending.size)for(const done of b.waiters)done()}
      return {}
    }
    if(!['snapshot','edit','save','create','open','copy','undo','redo','hide','resolve','rename','duplicate','acknowledge'].includes(action))throw Error('未知请求')
    const copyOut=action==='duplicate'&&a.root!==undefined&&a.root!==b.root
    return this.execute(sid,a,{client:true,id:a.id,journal:copyOut||action==='edit'})
  }
  async execute(sid,args,options={}){
    const {action,owner}=args
    if(options.client&&['create','open','copy'].includes(action)){
      const {roots,anchor}=await workspaceScope(this.ctx,sid)
      if(roots.length!==1||roots[0]!==anchor||args.root!==undefined)throw Error('请通过文稿选择页明确工作区目录')
    }
    if(args.documentId!==undefined && ['create','open','copy'].includes(action))throw Error('已绑定的文稿不能替换目标')
    const b=options.journal?await this.books.get(this.recordKey(sid,args.documentId)):await this.load(sid,args.documentId)
    if(options.expectedRoot!==undefined && b.root!==options.expectedRoot)throw stale()
    const id=options.id && JSON.stringify([options.client?owner:'tool',options.id])
    if(id && b.receipts.has(id))return b.receipts.get(id)
    const epoch=b.m.epoch()
    // Composition completion is a separate RPC. Never wait for it inside the queue.
    if(!options.client && !['nativeEnd','state'].includes(action))await this.waitInput(b,options.signal)
    if(id && b.receipts.has(id))return b.receipts.get(id)
    const work=serial(b,async()=>{
      if(!options.journal)await this.scope(sid,b.root,b.anchor)
      else {
        if(this.closed||this.books.get(b.record)===undefined||!args.revision)throw stale()
        await this.journalScope(sid,b.root,b.anchor)
      }
      options.signal?.throwIfAborted()
      if(action!=='nativeEnd' && epoch!==b.m.epoch())throw stale()
      b.signal=options.signal
      b.intentId=options.id??args.id??randomUUID()
      let locked=false
      try{
        if(action==='nativeBegin'){
          if(this.locks.has(b.key))throw Error('文件操作尚未结束')
          this.checkTarget(b,b.key)
          this.locks.set(b.key,b)
          locked=true
        }
        const result=await this.perform(b,args,options)
        if(locked && result.success){
          locked=false
          b.nativeId=args.id
          b.release=setTimeout(()=>{if(this.locks.get(b.key)===b)this.locks.delete(b.key)},45000)
          b.release.unref?.()
        }
        return result
      }finally{
        if(locked || (action==='nativeEnd' && b.nativeId===args.id)){
          clearTimeout(b.release)
          this.locks.delete(b.key)
          b.nativeId=null
        }
        b.signal=undefined
      }
    })
    if(id){
      b.receipts.set(id,work)
      const limit=options.client?Math.min(32,Math.max(3,Math.floor(2097152/(b.m.snapshot().text.length||1)))):32
      while(b.receipts.size>limit)b.receipts.delete(b.receipts.keys().next().value)
    }
    return work
  }
  async perform(b,a,{client,tool}){
    const {m}=b,{action,owner}=a,s=m.snapshot()
    const turn=this.turns.get(b.sid)
    if(!b.documentId && !client && turn?.switched && !['nativeEnd','state'].includes(action))throw Error('文稿已关闭或切换，请重新核对目标')
    if(b.unconfirmed&&b.operation&&['save','nativeBegin','compose','undo','redo'].includes(action))throw Error('请先核对 '+s.path+' 和 '+b.unconfirmed)
    if(a.foreign && (s.dirty || b.pending.size))throw Error(blocked)
    if(client&&a.root!==undefined&&action!=='duplicate'&&a.root!==b.root)throw stale()
    if(client && a.path && ['copy','create','open'].includes(action) && typeof a.path!=='string')throw Error('文稿路径无效')
    if(action==='snapshot'){
      if(!s.nativeConflict&&!b.unconfirmed)await m.refresh()
      if(s.version!==m.snapshot().version){b.revision=randomUUID();await this.persist(b);this.publish(b)}
      return this.frame(b)
    }
    if(client && a.revision!==b.revision)throw stale()
    if(b.review&&s.dirty&&!s.fresh&&['nativeBegin','undo','redo','close','open','create'].includes(action))
      throw Error('请先核对恢复稿')
    if(client && ['save','hide'].includes(action) && a.path && s.path!==a.path)throw stale()
    if(action!=='nativeEnd' && action!=='state' && b.pending.size && !(client && ['edit','resolve'].includes(action) && b.pending.has(owner)))throw Error(blocked)
    if(s.busy && action!=='nativeEnd' && action!=='state' && !(action==='edit' && s.nativeInput))throw Error('文稿正在同步')
    const pane=visible(b)
    if(action==='state'){
      const r=await m.run(a)
      const selection=pane?.selection
      const {start,end,target,excerpt,startLine,endLine,length,...info}=r
      if(selection){
        m.select(...selection)
        Object.assign(info,await m.run(a))
      }
      if(s.fresh)Object.assign(info,{saved:false,fresh:true,file_path:undefined})
      if(untitled(s.path)){
        if(s.fresh)Object.assign(info,{needs_name:true,notice:namingPrompt})
        else info.notice='已有文件仍叫“未命名”。请提醒用户点击保存为它改名，不要另建文件。'
      }
      return {...info,pristine:b.pristine,visible:!!pane,mode:pane?.mode,selectionAvailable:!!pane,
        ...(b.pending.size && {saved:false,dirty:true,status:blocked})}
    }
    let result={success:true}
    if(action==='reveal' && !a.query && !a.target && !a.mode && a.paragraph===undefined){
      if(!pane?.selection)return {success:false,error:'当前没有有效选区，请指定段落或原文'}
      m.select(...pane.selection)
    }
    if(action==='acknowledge'){
      if(!b.unconfirmed||a.destination!==b.unconfirmed)throw stale()
      if(!s.fresh){
        const current=await document(this.ctx,{sessionId:b.sid,anchor:b.anchor,expectedRoot:b.root,expectedKey:b.key,action:'read',path:s.path})
        if(current.version!==s.version)throw Error('原稿已变化，请先重新核对')
      }
      b.operation=undefined
      b.unconfirmed=undefined
      b.review=!!s.dirty
      m.set({error:false,status:s.dirty?'保留原稿，尚未保存':'保留原稿，未删除其他文件'})
    }else if(action==='compose'&&!client){
      if(!b.pristine||s.dirty||s.text||b.hidden||s.nativeConflict||b.unconfirmed||b.pending.size||
          (a.expected && b.revision!==a.expected))throw Error('起稿前文稿已变化，请确认续写还是另写')
      if(typeof a.text!=='string'||Buffer.byteLength(a.text)>1048576||a.text.includes('\0'))throw Error('请核对正文')
      if(!s.fresh){
        const disk=await document(this.ctx,{sessionId:b.sid,anchor:b.anchor,expectedRoot:b.root,expectedKey:b.key,action:'read',path:s.path})
        if(disk.version!==s.version||disk.text)throw stale()
      }
      const normalized=a.text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n')
      m.set({text:normalized,dirty:true})
      try{
        if(s.fresh)await this.allocate(()=>this.initial(b,b.automatic?a.path:undefined))
        else if(!await m.save())throw Error(m.snapshot().status)
      }catch(e){
        m.set(s)
        await this.persist(b)
        throw e
      }
      b.pristine=false
      result={...await m.run({action:'state'}),visible:!!pane}
    }else if(action==='edit'){
      if(!s.path||typeof a.text!=='string'||Buffer.byteLength(a.text)>1048576||a.text.includes('\0'))throw Error('请核对正文，最多 1 MiB')
      this.checkTarget(b,b.key)
      m.manual(a.text)
      if(s.fresh&&untitled(s.path))m.set({status:'草稿已暂存'})
      b.pristine=false
      b.review=a.review===true
      b.pending.delete(owner)
    }else if(action==='resolve'){
      if(typeof a.text!=='string'||Buffer.byteLength(a.text)>1048576||a.text.includes('\0'))throw Error('草稿无效')
      const disk=await document(this.ctx,{sessionId:b.sid,anchor:b.anchor,expectedRoot:b.root,expectedKey:b.key,action:'read',path:s.path})
      if(a.version!==disk.version)throw stale()
      m.set({dirty:false,nativeConflict:false,version:undefined})
      if(!await m.refresh()||m.snapshot().version!==a.version){
        m.set({...s,nativeConflict:true,error:true,canUndo:false,canRedo:false})
        throw stale()
      }
      m.set({saveError:null,error:false})
      if(!a.discard)m.manual(a.text)
      b.review=!a.discard
      b.pending.delete(owner)
    }else if(action==='rename'||action==='duplicate'){
      try{Object.assign(result,await this.allocate(()=>this.fileAction(b,a)))}
      catch(e){
        if(s.version!==m.snapshot().version)b.revision=randomUUID()
        if(b.unconfirmed)m.set({error:true,status:e.message})
        await this.persist(b)
        this.publish(b)
        throw e
      }
    }else if(s.fresh&&untitled(s.path)&&(action==='hide'||action==='close')){
      b.hidden=![...b.views.values()].some(v=>v.owner!==owner&&v.visible)
      result={success:true,saved:false,draft:s.dirty,path:s.path}
    }else if(action==='save'&&a.name!==undefined){
      if(!s.fresh||!untitled(s.path)||typeof a.name!=='string'||a.expected&&b.revision!==a.expected||b.unconfirmed)throw stale()
      const parts=s.path.split('/'),leaf=parts.pop()
      const ext=a.name.trim().match(/\.(md|txt)$/i)?.[0]??leaf.match(/\.(md|txt)$/i)[0]
      const dest=namedPath(parts.join('/'),a.name,ext)
      if(untitled(dest))throw Error(namingPrompt)
      await this.allocate(()=>this.initial(b,dest))
      b.automatic=false
      result={success:true,saved:true,path:dest}
    }else if(s.fresh && (action==='save'||action==='hide'&&s.dirty)){
      await this.allocate(()=>this.initial(b))
    }else if(action==='save'||action==='hide'){
      if(action==='hide')b.hidden=![...b.views.values()].some(v=>v.owner!==owner&&v.visible)
      if(b.review && action==='hide' && s.dirty)throw Error('请先核对恢复稿')
      if(!await m.save())result={success:false,error:m.snapshot().status}
      else if(action==='save' && s.dirty&&!b.operation)b.unconfirmed=undefined
    }else if(action==='close'){
      result=await m.run(a,undefined,m.epoch(),()=>{})
      if(result.success)b.hidden=true
    }else{
      result=await m.run(a)
      if(result.success && ['open','create','copy','reveal'].includes(action)){
        if(client || b.views.size)b.hidden=false
        if(tool && !b.views.size && !b.hidden && action!=='reveal')b.resume=b.m.epoch()
      }
    }
    const next=m.snapshot()
    if(!next.dirty&&!b.unconfirmed)b.review=false
    if(s.path!==next.path||s.version!==next.version||s.text!==next.text||action==='resolve')b.revision=randomUUID()
    if(!b.documentId && turn && client && action!=='rename' && (s.path!==next.path || action==='hide'))turn.switched=true
    if(s.path!==next.path && action!=='rename' && !s.fresh){
      b.generation=randomUUID()
      b.key=await this.target(b.root,next.path)
    }
    try{
      if(action!=='reveal' && (action!=='nativeBegin' || s.dirty))await this.persist(b)
    }catch{
      const error='恢复记录未确认，请核对当前文件，勿重复写入'
      m.set({status:error,error:true})
      if(action==='nativeBegin' && result.success)await m.run({action:'nativeEnd',id:a.id,failed:true})
      if(!client)return {...result,error,success:false}
      throw Error(error)
    }finally{this.publish(b)}
    if(client)return {...this.frame(b),...result,...(['undo','redo'].includes(action)&&{historyMark:next.mark}),...(next.nativeConflict && {code:'FS_STALE_VERSION'})}
    if(tool && result.success && ['create','open','copy','reveal','close'].includes(action)){
      const v=pane??(b.views.size===1?[...b.views.values()][0]:null)
      const ok=v && await this.display(b,v,action,a.mode,next.mark)
      result.visible=!!ok && action!=='close'
      if(!ok && action==='close')result.closed=false
      if(!ok && action!=='close'){
        result.displayFailed=true
        if(action==='reveal')Object.assign(result,{success:false,error:'未确认展示，当前视图不可用'})
      }
    }
    return result
  }
  display(b,v,action,mode,mark,openId){
    return new Promise(resolve=>{
      const timer=setTimeout(()=>v.finish?.(false),2500)
      v.finish=ok=>{clearTimeout(timer);delete v.display;delete v.finish;resolve(ok)}
      v.display={id:randomUUID(),action,mode,mark,openId}
      this.publish(b)
    })
  }
  async dispose(){
    this.closed=true
    await Promise.allSettled(this.opening.values())
    for(const init of this.books.values()){
      const b=await init.catch(()=>null)
      if(!b)continue
      clearTimeout(b.fallback)
      clearTimeout(b.release)
      clearTimeout(b.idle)
      for(const done of b.waiters)done()
      for(const v of b.views.values()){v.finish?.(false);v.wake?.()}
      await b.tail
    }
    await this.packing
    await Promise.all([...this.cold.values()].map(row=>discard(row.file)))
    this.cold.clear()
    this.active.clear()
    this.books.clear()
    this.turns.clear()
    this.locks.clear()
  }
}
