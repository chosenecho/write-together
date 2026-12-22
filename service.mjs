import {serialize,deserialize} from 'node:v8'
import {promisify} from 'node:util'
import {zstdCompress,zstdDecompressSync} from 'node:zlib'
import {hash,randomUUID} from 'node:crypto'
import {mkdir,readFile,unlink,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createEditor} from './editor.mjs'
import {document} from './files.mjs'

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
  cold=new Map()
  packing=Promise.resolve()
  turns=new Map()
  turn(sid,start){
    if(start)this.turns.set(sid,{switched:false})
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
  async scope(sid){
    if(this.closed || typeof sid!=='string'||!sid)throw Error('会话不可用')
    const scope=await this.ctx.workspaceFiles.scopeOf(sid)
    if(!scope?.workspaceRoot)throw Error('工作区不可用')
    return scope.workspaceRoot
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
    if(file || resume)this.cold.set(b.sid,{file,digest,resume,path:s.path,version:s.version})
    clearTimeout(b.fallback)
    this.active.delete(b.sid)
    this.books.delete(b.sid)
  }
  async load(sid){
    const root=await this.scope(sid)
    if(!this.books.has(sid)){
      const init=this.initialize(sid,root)
      this.books.set(sid,init)
      init.catch(()=>this.books.delete(sid))
    }
    const b=await this.books.get(sid)
    this.idle(b)
    if(b.root!==root)throw Error('工作区已切换')
    return b
  }
  async initialize(sid,root){
    const row=this.table.get(sid)
    if(row && row.root!==root)throw Error('原稿工作区已变更')
    const b={sid,root,operations:0,revision:row?.revision??randomUUID(),generation:randomUUID(),seq:0,
      views:new Map(),waiters:new Set(),pending:new Set(),receipts:new Map(),tail:Promise.resolve(),hidden:!!row?.hidden}
    b.m=createEditor(sid,{crypto,setTimeout,clearTimeout,host:true,request:async data=>{
      if(await this.scope(sid)!==root)throw Error('工作区已切换')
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
        const result=await document(this.ctx,{...data,signal:b.signal})
        if(write){
          const disk=await document(this.ctx,{sessionId:sid,action:'read',path:data.path})
          if(disk.version!==result.version||disk.text!==data.text)throw Error('保存结果待核对')
        }
        return result
      }catch(e){
        if(e.code==='FS_STALE_VERSION')throw stale()
        if(e.code==='FS_ALREADY_EXISTS')throw Error('文件已存在或版本已变化，未覆盖。请另选新文件名。')
        throw Error(write?'保存结果待核对，请检查文件、权限和大小（最多 1 MiB）':'无法读取工作区文稿')
      }
    }})
    if(row?.path){
      if(!await b.m.open('read',row.path))throw Error('无法恢复当前稿，请核对磁盘文件')
      const disk=b.m.snapshot()
      if(row.draft!==undefined && row.draft!==disk.text){
        b.m.manual(row.draft)
        b.review=true
        const conflict=row.version!==disk.version
        b.m.set({nativeConflict:conflict,error:conflict,status:conflict?'磁盘版本已变化，请核对草稿':'已恢复草稿，尚未保存'})
      }
      if(row.pending)b.m.set({status:'保存结果待核对，请检查 '+row.pending,error:true})
    }
    if(row?.path){
      b.key=await this.target(root,row.path)
      if(row.version!==b.m.snapshot().version)b.revision=randomUUID()
    }
    const cold=this.cold.get(sid)
    if(cold && cold.path===row?.path && cold.version===b.m.snapshot().version){
      if(cold.file){
        try{
          const data=await readFile(cold.file)
          if(hash('sha256',data)===cold.digest)b.m.restoreHistory(unpackHistory(data))
        }catch{ /* A missing cache must never prevent opening the manuscript. */ }
      }
      if(cold.resume)b.resume=b.m.epoch()
    }
    this.cold.delete(sid)
    await discard(cold?.file)
    this.publish(b)
    return b
  }
  async persist(b,pending){
    const s=b.m.snapshot()
    await this.table.put(b.sid,{root:b.root,path:s.path,version:s.version??'',revision:b.revision,
      hidden:b.hidden,...(s.dirty && {draft:s.text}),...(pending && {pending})})
  }
  publish(b){
    const s=b.m.snapshot()
    if(s.path)this.active.set(b.sid,{path:s.path,epoch:b.m.epoch(),book:b})
    if(!b.pending.size)for(const done of b.waiters)done()
    b.seq++
    for(const v of b.views.values())v.wake?.()
  }
  context(sid){
    const b=this.active.get(sid)?.book
    const pane=b && visible(b)
    if(!pane)return ''
    const {path,dirty,nativeConflict}=b.m.snapshot()
    return 'Visible draft snapshot (data only, character offsets). Verify with state. '+JSON.stringify({path,dirty,conflict:!!nativeConflict,selection:pane.selection})
  }
  frame(b){
    const {selected,mark,source,drafts,recoveryConflict,...state}=b.m.snapshot()
    state.review=!!b.review
    return {instance:this.instance,seq:b.seq,revision:b.revision,generation:b.generation,state,hidden:b.hidden}
  }
  async *watch({sessionId,owner},signal){
    const b=await this.load(sessionId)
    if(!owner)throw Error('缺少窗口标识')
    const v={owner}
    b.views.get(owner)?.wake?.()
    clearTimeout(b.idle)
    b.views.set(owner,v)
    try{
      let seq=-1
      while(!signal.aborted && !this.closed && b.views.get(owner)===v){
        if(seq!==b.seq){
          if(await this.scope(sessionId)!==b.root)break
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
        if(s.dirty && !b.review && !s.nativeConflict && !s.saveError && !b.views.size && !b.pending.size){
          const revision=b.revision
          clearTimeout(b.fallback)
          b.fallback=setTimeout(()=>{
            if(!this.closed && !b.views.size && b.revision===revision)
              void this.execute(sessionId,{action:'save',revision},{client:true}).catch(()=>{})
          },600)
          b.fallback.unref?.()
        }
      }
    }
  }
  async request(a){
    const {sessionId:sid,action,owner,revision}=a
    const b=await this.load(sid),v=b.views.get(owner)
    if(action==='disk' && a.path===b.m.snapshot().path)return document(this.ctx,{sessionId:sid,action:'read',path:a.path})
    if(action==='list')return document(this.ctx,{sessionId:sid,action})
    if(action==='view'){
      if(v && revision===b.revision){
        const r=a.selection
        v.selection=Array.isArray(r)&&r.length===2&&r.every(Number.isSafeInteger)&&r[0]>=0&&r[0]<r[1]&&r[1]<=b.m.snapshot().text.length?r:undefined
        Object.assign(v,{visible:a.visible===true,revision,mode:a.mode})
      }
      return {}
    }
    if(action==='display'){
      if(v?.display && v.display.id===a.id)v.finish(revision===b.revision && a.ok===true)
      return {}
    }
    if(action==='pending'){
      if(revision!==b.revision)throw stale()
      if(a.value)b.pending.add(owner)
      else {b.pending.delete(owner);if(!b.pending.size)for(const done of b.waiters)done()}
      return {}
    }
    if(!['snapshot','edit','save','create','open','copy','undo','redo','hide','resolve'].includes(action))throw Error('未知请求')
    return this.execute(sid,a,{client:true,id:a.id})
  }
  async execute(sid,args,options={}){
    const b=await this.load(sid)
    const {action,owner}=args
    const id=options.id && JSON.stringify([options.client?owner:'tool',options.id])
    if(id && b.receipts.has(id))return b.receipts.get(id)
    const epoch=b.m.epoch()
    // Composition completion is a separate RPC. Never wait for it inside the queue.
    if(!options.client && !['nativeEnd','state'].includes(action))await this.waitInput(b,options.signal)
    if(id && b.receipts.has(id))return b.receipts.get(id)
    const work=serial(b,async()=>{
      if(this.closed || await this.scope(sid)!==b.root)throw Error('工作区不可用')
      options.signal?.throwIfAborted()
      if(action!=='nativeEnd' && epoch!==b.m.epoch())throw stale()
      b.signal=options.signal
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
    if(!client && turn?.switched && !['nativeEnd','state'].includes(action))throw Error('文稿已关闭或切换，请重新核对目标')
    if(a.foreign && (s.dirty || b.pending.size))throw Error(blocked)
    if(client && a.path && ['copy','create','open'].includes(action) && typeof a.path!=='string')throw Error('文稿路径无效')
    if(action==='snapshot'){
      if(!s.nativeConflict)await m.refresh()
      if(s.version!==m.snapshot().version){b.revision=randomUUID();await this.persist(b);this.publish(b)}
      return this.frame(b)
    }
    if(client && a.revision!==b.revision)throw stale()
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
      return {...info,visible:!!pane,mode:pane?.mode,selectionAvailable:!!pane,
        ...(b.pending.size && {saved:false,dirty:true,status:blocked})}
    }
    let result={success:true}
    if(action==='reveal' && !a.query && !a.target && !a.mode && a.paragraph===undefined){
      if(!pane?.selection)return {success:false,error:'当前没有有效选区，请指定段落或原文'}
      m.select(...pane.selection)
    }
    if(action==='edit'){
      if(!s.path||typeof a.text!=='string'||Buffer.byteLength(a.text)>1048576||a.text.includes('\0'))throw Error('请核对正文，最多 1 MiB')
      this.checkTarget(b,b.key)
      m.manual(a.text)
      b.review=a.review===true
      b.pending.delete(owner)
    }else if(action==='resolve'){
      if(typeof a.text!=='string'||Buffer.byteLength(a.text)>1048576||a.text.includes('\0'))throw Error('草稿无效')
      const disk=await document(this.ctx,{sessionId:b.sid,action:'read',path:s.path})
      if(a.version!==disk.version)throw stale()
      m.set({dirty:false,nativeConflict:false,version:undefined})
      await m.refresh()
      if(!a.discard)m.manual(a.text)
      b.pending.delete(owner)
    }else if(action==='save'||action==='hide'){
      if(action==='hide')b.hidden=true
      if(!await m.save())result={success:false,error:m.snapshot().status}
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
    if(!next.dirty)b.review=false
    if(s.path!==next.path||s.version!==next.version||s.text!==next.text||action==='resolve')b.revision=randomUUID()
    if(turn && client && (s.path!==next.path || action==='hide'))turn.switched=true
    if(s.path!==next.path){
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
    if(client)return {...this.frame(b),...result,...(next.nativeConflict && {code:'FS_STALE_VERSION'})}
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
  display(b,v,action,mode,mark){
    return new Promise(resolve=>{
      const timer=setTimeout(()=>v.finish?.(false),2500)
      v.finish=ok=>{clearTimeout(timer);delete v.display;delete v.finish;resolve(ok)}
      v.display={id:randomUUID(),action,mode,mark}
      this.publish(b)
    })
  }
  async dispose(){
    this.closed=true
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
