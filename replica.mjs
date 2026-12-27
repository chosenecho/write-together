import {createEditor,untitled} from './editor.mjs'

export function connect(ctx,remote){
  let unmount,closed=false
  const ready=(async()=>{
    unmount=await ctx.remote.$mount(remote)
    if(closed){await unmount();throw Error('写作已卸载')}
    return new Promise(resolve=>ctx.inject(['remote:writingTogether'],inner=>resolve(inner.remote)))
  })()
  ctx.effect(()=>async()=>{closed=true;await unmount?.()})
  return ready
}

export function replica(sessionId,ready,window,documentId,windowId){
  const owner=crypto.randomUUID()
  let exposed=true
  let initialRead,instance,quoted,seq=-1,revision,generation,subscription,tail=Promise.resolve(),unsent=false,serial=0
  async function rpc(action,data={}){
    const api=await ready
    const body=JSON.stringify({sessionId,owner,documentId,action,revision,id:crypto.randomUUID(),...data})
    let r
    try{
      const result=await api.writingTogether.request(body)
      if(!result.ok)throw Error()
      r=JSON.parse(result.value??result.data??result.result)
      if(!r||typeof r!=='object')throw Error()
    }catch{
      if(action==='disk')throw Error('无法读取文件，请检查位置和权限。')
      if(['roots','directory','catalog','list'].includes(action))throw Error('无法获取工作区目录')
      // Even resolve and hide can persist changes. Only exempt known reads.
      throw Error('连接中断，保存结果待核对')
    }
    if(r.error && typeof r.error==='string')throw Object.assign(Error(r.error),{code:r.code})
    return r
  }
  function failure(e){
    m.flushStash()
    m.set({error:true,status:e.message,saveError:e.message,...(e.code==='FS_STALE_VERSION' && {nativeConflict:true})})
    return false
  }
  function enqueue(fn){
    const task=tail.then(fn)
    tail=task.catch(()=>{})
    return task
  }
  const env={crypto,setTimeout,clearTimeout,
    get localStorage(){return window.localStorage},get sessionStorage(){return window.sessionStorage},
    request:async data=>{
      if(data.action==='list')return rpc('list')
      if(data.action==='read' && !data.opening)return rpc('disk',{path:data.path})
      return enqueue(async()=>{
        const action=data.opening==='read'?'open':data.opening??data.action
        if(unsent)throw Error('输入尚未同步，已暂停相关读写')
        if(action==='save' && data.path!==m.snapshot().path)throw Error('文稿已切换')
        const r=await rpc(action,{path:data.path,...(action==='create' && {text:data.text})})
        accept(r,true)
        const s=r.state
        return {binding:{path:s.path,filePath:s.filePath,fresh:s.fresh},version:s.version,workspaceId:s.workspaceId,filePath:s.filePath,text:s.bom+s.text.replace(/\n/g,s.eol)}
      })
    }}
  const m=createEditor(sessionId,env)
  function accept(frame,metadataOnly=false,resolved=false){
    if(frame.documentId!==documentId)throw Error('文稿绑定已变化，请重新打开')
    if(instance && instance!==frame.instance){
      if(unsent || m.snapshot().composing)throw Error('输入尚未同步，已暂停相关读写')
      seq=-1
    }
    instance=frame.instance
    if(frame.seq<seq)return false
    const s=m.snapshot(),next=frame.state
    if(!metadataOnly && (unsent || s.composing || s.saving || s.copying || s.opening))return false
    if(!resolved && !metadataOnly && s.dirty && s.nativeConflict && s.text!==next.text)return false
    const switching=generation!==frame.generation
    if(switching||next.text!==s.text)quoted=null
    seq=frame.seq;revision=frame.revision;generation=frame.generation
    if(!metadataOnly){
      m.receive(next,switching)
      if(switching && !next.dirty && m.snapshot().dirty)submit()
    }
    return true
  }
  function submit(){
    unsent=true
    const token=++serial
    return enqueue(async()=>{
      if(token!==serial || m.snapshot().composing)return
      const r=await rpc('edit',{text:m.snapshot().text,review:m.snapshot().review===true})
      accept(r,true)
      if(token===serial){
        unsent=false
        m.set({...(r.state.fresh&&untitled(r.state.path)&&!m.snapshot().error&&{status:'草稿已暂存'}),pristine:r.state.pristine,canUndo:r.state.canUndo,canRedo:r.state.canRedo,historyNotice:r.state.historyNotice})
      }
    }).catch(failure)
  }
  function report(){
    if(!subscription || !revision)return
    const {selected,source}=m.snapshot()
    void rpc('view',{visible:exposed&&m.visible()&&!window.document.hidden,mode:source?'source':'formatted',
      selection:selected?[selected.start,selected.end]:quoted}).catch(()=>{})
  }
  async function display(d,live){
    if(!live() || unsent || m.snapshot().composing)return false
    if(d.openId)return subscription.show(d.openId)
    if(d.action==='close'){await subscription.hide();exposed=false;report();return true}
    const s=m.snapshot()
    m.set({mark:d.mark??null,...(d.mode && {source:d.mode==='source'})})
    await subscription.show()
    for(let i=0;i<50 && live() && s.path===m.snapshot().path;i++){
      if(m.reveal()){
        report()
        if(d.mark)setTimeout(()=>{if(m.snapshot().mark===d.mark)m.set({mark:null})},1800)
        return true
      }
      await new Promise(resolve=>setTimeout(resolve,32))
    }
    return false
  }
  function watch(show,hide,resume){
    const sub={show,hide}
    subscription=sub
    const live=()=>subscription===sub
    const start=async()=>{
      const api=await ready
      if(!live())return
      const body=JSON.stringify({sessionId,owner,documentId,windowId})
      const stream=sub.stream=api.$stream({name:'writing:'+owner,open:signal=>api.writingTogether.watch(body,signal),ended:()=>new Error('写作连接中断')})
      let last
      for await(const frame of stream){
        if(!live())break
        const r=JSON.parse(frame.value)
        frame.accept()
        // The initial snapshot may still be checking the disk. Do not expose
        // an older watch frame as editable while that check advances revision.
        if(!instance&&initialRead){
          await initialRead
          if(!live())break
        }
        if(r.instance===instance && r.seq<seq)continue
        const applied=accept(r)
        report()
        if(r.resume && applied && live())await resume?.()
        if(r.display && last!==r.display.id){
          last=r.display.id
          const ok=applied && await display(r.display,live).catch(()=>false)
          if(live())await rpc('display',{id:last,ok})
        }
      }
    }
    void start().catch(e=>{if(live())failure(e)})
    window.document.addEventListener('visibilitychange',report)
    return ()=>{
      window.document.removeEventListener('visibilitychange',report)
      if(live())subscription=null
      void sub.stream?.dispose()
      m.flushStash()
    }
  }
  const refresh=()=>{
    const read=enqueue(async()=>{
      const r=await rpc('snapshot')
      accept(r)
      report()
    }).catch(failure)
    if(!instance)initialRead=read
    return read
  }
  return {...m,report,expose(value){exposed=value;report()},revision:()=>revision,rpc,watch,refresh,restore:refresh,
    async save(){
      const s=m.snapshot()
      if(s.review&&!s.fresh||s.fresh&&untitled(s.path))return false
      if(s.fresh&&!s.dirty)m.set({dirty:true})
      return m.save()
    },
    async confirmSave(){return m.save()},
    async file(action,options={}){
      const s=m.snapshot()
      if(s.composing||s.busy||s.saving)throw Error('请等待输入或保存结束')
      m.pause()
      m.flushStash()
      m.set({busy:true,copying:true})
      try{
        return await enqueue(async()=>{
          if(unsent)throw Error('输入尚未同步')
          const result=await rpc(action,options)
          m.set({busy:false,copying:false})
          accept(result,false,action==='resolve'||action==='duplicate')
          report()
          if(m.snapshot().fresh&&m.snapshot().dirty&&!m.snapshot().review)m.resumeSave()
          return result
        })
      }catch(e){
        m.set({busy:false,copying:false})
        await refresh()
        if(m.snapshot().pendingPath)m.set({error:true,status:e.message})
        throw e
      }finally{m.set({busy:false,copying:false})}
    },
    async open(...args){
      const ok=await m.open(...args)
      if(ok && m.snapshot().dirty && !unsent)await submit()
      return ok
    },
    bind(v){
      const interrupted=v && m.snapshot().composing
      m.bind(v)
      if(interrupted && !m.snapshot().composing)void submit()
      queueMicrotask(report)
    },
    manual(text){quoted=null;m.manual(text);if(!m.snapshot().composing)void submit()},
    select(...args){quoted=null;m.select(...args);report()},
    quote(area,actions){
      const {path}=m.snapshot()
      const en=window.document?.documentElement?.lang?.startsWith('en')
      const range=area.selectionStart+'-'+area.selectionEnd
      m.quote(area,windowId&&actions?{insertQuote:(text,summary)=>actions.insertQuote(
        (en?path+' · '+text+'\n[Writing quote ':'《'+path+'》 · '+text+'\n（写作引用，原文位置 '+range+'，请按来源核对）\n[写作引用 ')+(documentId??'legacy')+' '+revision+' '+range+']',
        {...summary,detail:text,title:path+' · '+summary.title,label:path+' · '+summary.label})}:actions)
      if(!m.snapshot().quoteError){
        quoted=[area.selectionStart,area.selectionEnd]
        if(windowId)void rpc('quotation',{start:quoted[0],end:quoted[1]}).catch(()=>{})
      }
      report()
    },
    set(change){
      m.set(change)
      if(change.composing===true)void rpc('pending',{value:true}).catch(failure)
      if(change.composing===false)void submit()
      if('source' in change || 'selected' in change)report()
    },
    async close(reopen){
      const view=subscription,path=m.snapshot().path
      if(m.snapshot().fresh&&untitled(path)&&!m.snapshot().composing&&!m.snapshot().pendingPath){
        m.pause()
        m.flushStash()
        try{
          return await enqueue(async()=>{
            if(unsent||m.snapshot().path!==path)throw Error('草稿尚未同步')
            const r=await rpc('hide',{path})
            return r.hidden
          })
        }catch(e){failure(e);return reopen?.()}
      }
      if(m.snapshot().review&&m.snapshot().dirty){m.flushStash();return reopen?.()}
      await m.close(()=>{if(documentId || (view===subscription && view))return reopen?.()})
      if(!m.snapshot().dirty && path===m.snapshot().path)await enqueue(()=>rpc('hide',{path})).catch(failure)
    },
    history:action=>enqueue(async()=>{
      const r=await rpc(action)
      if(accept(r)&&r.state&&!r.state.error){
        const mark=r.historyMark
        m.set({historyAction:action,mark})
        setTimeout(()=>{if(m.snapshot().historyAction===action)m.set({historyAction:null,...(m.snapshot().mark===mark&&{mark:null})})},2000)
      }
      return r
    }).catch(failure),
    async recoverStash(copy){
      const conflict=m.snapshot().nativeConflict
      if(await m.recoverStash(copy) && !copy){
        if(conflict)return resolve(false)
        await submit()
      }
    },
    async discardStash(){
      const conflict=m.snapshot().nativeConflict
      await m.discardStash()
      if(conflict && !m.snapshot().nativeConflict)await resolve(true)
    }}
  function resolve(discard){
    return enqueue(async()=>{
      const {text,version}=m.snapshot()
      const r=await rpc('resolve',{text,version,discard})
      unsent=false;accept(r)
    }).catch(failure)
  }
}
