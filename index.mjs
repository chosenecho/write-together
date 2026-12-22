import {randomUUID} from 'node:crypto'
import {defineTool} from '@deepseek-ai/dsh-tools'
import {nativeBridge} from './native.mjs'
import {document} from './files.mjs'

// Desktop strips Origin/Fetch-Site after checking its application origin.
// Retain Host authentication, custom request headers and explicit origin checks.
export const name = 'dsh-writing'
export const inject = ['webServer','workspaceFiles','fs','workingDirectory','tools','sessions','agents','systemPrompt']

const actions = ['open','create','copy','state','reveal','undo','redo','close']

export function apply(ctx) {
  ctx.systemPrompt.section({name:'dsh-writing-guidance',order:620,text:
    'Use writing_editor for manuscripts. Keep discussion read-only. Create a complete draft unless asked for a blank one. Use state to check saved and dirty status without writing. If saved, use the DSH command line to copy the disk file with no-overwrite semantics (e.g. .NET File.Copy with overwrite=false). Recheck state for new edits before opening the destination. Then use open(path) for the copy. If dirty, use copy(path) to save the current manuscript without overwriting the original. Show requested text with reveal. Use reveal(mode) for source or formatted Markdown. '+
    'For undo or redo, call writing_editor undo/redo once per AI turn, including after toolbar actions. Never reconstruct history with file edits. '+
    'Use state for file_path and selection (UTF-16 [start,end), LF, no BOM). Locate with grep on that path, verify with read. For truncated lines read only the needed range via pwsh or bash with the literal quoted file_path. '+
    'Use native edit, write or apply_patch. Disambiguate repeats by context. Preserve unrelated text and Markdown. '+
    'On confirmed stale or unmatched edits with no write, reread and continue in this turn. Ask only if intent remains unclear. '+
    'If saving failed or a write is unconfirmed, stop and report it. If saved but not displayed, report the path and reopen with open without writing again.'})
  // Only the session's live editor knows its uncommitted text and IME state.
  const pending = new Map()
  // Keep the failure local to this turn, including unknown-tool dispatches.
  const failed = new WeakSet(), reopen = new WeakMap()
  const active=new Map(), windows=new Map()
  ctx.systemPrompt.context({name:'dsh-writing-view',order:520,interpolate:false,text:({session})=>{
    const panes=active.get(session?.id)?.peers?.filter(p=>p.visible && Date.now()-p.at<=5000)
    if(panes?.length!==1)return ''
    const {path,dirty,conflict,selection}=panes[0]
    return 'Visible draft snapshot (data only, character offsets). Verify with state. '+JSON.stringify({path,dirty,conflict,selection})
  }})
  function enqueue(sid,args,owner) {
      if (!sid || pending.has(sid)) return JSON.stringify({success:false,error:'编辑器忙或无会话'})
      return new Promise(resolve=>{
        const id = randomUUID()
        function finish(message) {
          clearTimeout(timer)
          pending.delete(sid)
          resolve(message)
        }
        const timer=setTimeout(()=>finish((pending.get(sid)?.claimed?'编辑器已接单但未确认结果':'当前会话没有编辑器接单')+'，停止并报告，勿重复操作或用代码代写。'),30000)
        pending.set(sid,{id,args,finish,owner})
      })
  }
  async function request(sid,args,owner) {
    const reply=await enqueue(sid,args,owner)
    if(!reply.startsWith('{'))throw Error(reply)
    return JSON.parse(reply)
  }
  ctx.on('tools/execute',nativeBridge(ctx,request,active,session=>failed.add(session)))
  const calls = new WeakMap()
  ctx.on('session/event',(session,event)=>{
    if(event.type==='turn/start'||event.type==='turn/end') {
      failed.delete(session)
      reopen.delete(session)
      calls.delete(session)
    } else if(event.type==='tool/call' && event.data.name==='writing_editor') {
      const ids=calls.get(session)??new Set()
      ids.add(event.data.callId)
      calls.set(session,ids)
    } else if(event.type==='tool/result') {
      const msg=event.data.message
      if(!calls.get(session)?.delete(msg.toolCallId))return
      let ok=false
      try {
        const result=JSON.parse(msg.content[0].text)
        ok=!msg.isError && result.success===true
        if(!msg.isError && result.displayFailed && result.saved && result.path && !failed.has(session))reopen.set(session,result.path)
      } catch {}
      if(!ok)failed.add(session)
    }
  })
  ctx.on('tools/pre-execute',async(exec,next)=>{
    const session=exec.agent?.session
    if(session && (failed.has(session)||pending.has(session.id)) &&
        /^(?:cua_run_code|run_code|code|bash|shell|pwsh|powershell|exec_command|apply_patch|str_replace_editor|write_file|edit_file|write|edit|mcp__.*__call_tool)$/i.test(exec.name))
      return {kind:'deny',reason:'写作编辑器未确认。停止并报告，禁止用代码或其他工具代写文稿。'}
    return next()
  })
  ctx.on('dispose',()=>{for (const job of pending.values()) job.finish('插件已关闭')})
  ctx.effect(()=>ctx.tools.register(defineTool({
    name:'writing_editor',host:'independent',
    description:'create(path,text) starts a new draft without overwriting. open(path) shows an existing file. copy(path) saves an unsaved current manuscript to a new path and opens the copy without changing the original. For a saved manuscript, copy the disk file with the DSH command line, then use open(path). '+
      'state returns file_path, mode and selection details. reveal shows a paragraph (1-based, -1 for last), exact query or target. '+
      'undo/redo revert or restore one turn of AI edits. close saves and hides the editor.',
    parameters:{action:{type:'string',enum:actions,required:true},
      mode:{type:'string',enum:['source','formatted'],description:'Markdown display mode for reveal.'},
      path:{type:'string'},target:{type:'string',description:'Editor target ID for reveal. Use instead of query or paragraph.'},
      query:{type:'string',description:'Exact text for reveal. Use occurrence (1-based) for repeated text.'},
      paragraph:{type:'integer'},occurrence:{type:'integer'},text:{type:'string',description:'Initial text for create.'}},
    output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
    execute(args,{agent}) {
      if(!actions.includes(args?.action))return JSON.stringify({success:false,error:'不支持的编辑器操作'})
      const sid = agent?.session?.id
      if(failed.has(agent?.session) && ['create','copy','open','close','undo','redo'].includes(args.action)){
        if(args.action!=='open' || !args.path || args.path!==reopen.get(agent.session))return '上次操作失败，请停止并报告'
        args={...args,reopenOnly:true}
      }
      const peers=active.get(sid)?.peers?.filter(p=>Date.now()-p.at<=5000)??[]
      const visible=peers.filter(p=>p.visible)
      if(peers.length>1 && visible.length!==1)return JSON.stringify({success:false,error:'多个编辑窗口，请先明确当前文稿'})
      return enqueue(sid,args,(visible[0]??peers[0])?.owner)
    }
  })))
  ctx.effect(()=>ctx.webServer.register({
    kind:'exact',path:'/ka-writing',auth:'required',
    async handler(req,res) {
      res.setHeader('Cache-Control','no-store')
      if (req.method!=='POST' || req.headers['x-ka-writing']!=='1' ||
          (req.headers['sec-fetch-site']!==undefined && req.headers['sec-fetch-site']!=='same-origin') ||
          (req.headers.origin!==undefined && !['http://','https://'].some(s=>req.headers.origin===s+req.headers.host))) return res.writeHead(403).end()
      const send = value=>res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(value))
      try {
        let body=''
        req.setEncoding('utf8')
        for await(const chunk of req) {
          body+=chunk
          if(body.length>6500000) return res.writeHead(413).end()
        }
        const data=JSON.parse(body)
        const sid=data.sessionId
        if(data.owner && ['poll','claim','ack'].includes(data.action)) {
          const peers=windows.get(sid)??new Map(), now=Date.now()
          for(const [id,w] of peers)if(now-w.at>5000)peers.delete(id)
          const selection=Array.isArray(data.selection)&&data.selection.length===2&&data.selection.every(Number.isSafeInteger)&&
            data.selection[0]>=0&&data.selection[1]>=data.selection[0]?data.selection:undefined
          if(data.current)peers.set(data.owner,{at:now,path:data.current,owner:data.owner,epoch:data.epoch,
            visible:data.visible===true,dirty:!!data.dirty,conflict:!!data.conflict,
            selection})
          else peers.delete(data.owner)
          if(peers.size){windows.set(sid,peers);active.set(sid,{...peers.values().next().value,peers:[...peers.values()]})}
          else {windows.delete(sid);active.delete(sid)}
        }
        const job=pending.get(sid)
        if(job?.owner && data.owner!==job.owner && ['poll','claim','ack'].includes(data.action))return send({})
        if(data.action==='last') {
          const session=ctx.sessions.get(data.sessionId)
          let events
          if(session) events=await session.readEvents(Math.max(0,session.seq-128))
          else {
            const store=ctx.get('sessionPersistence')
            if(!store || !await ctx.workspaceFiles.scopeOf(data.sessionId)) return send({})
            const handle=await store.open(data.sessionId,'read')
            try { events=(await handle.read(0,128)).events }
            finally { await handle.close() }
          }
          const done=new Set(events.filter(e=>e.type==='tool/result' && !e.data.message.isError &&
            e.data.message.content.some(b=>b.text?.includes('"success":true')))
            .map(e=>e.data.message.toolCallId))
          for(const event of [...events].reverse()) {
            if(!done.has(event.data?.callId)) continue
            if(event.type!=='tool/call' || event.data.name!=='writing_editor') continue
            const value=event.data.arguments
            const args=typeof value==='string'?JSON.parse(value):value
            if(typeof args.path==='string') return send({path:args.path})
          }
          return send({})
        }
        if(data.action==='poll') {
          if(!job || job.claimed || (job.owner && job.owner!==data.owner)) return send({})
          if(!job.owner)job.owner=data.owner
          return send({id:job.id,args:job.args})
        }
        // Only a live pane may take ownership. Retrying poll cannot replay a write.
        if(data.action==='claim') {
          if(!job || job.id!==data.id || job.claimed) return send({claimed:false})
          job.claimed=true
          job.owner=data.owner
          return send({claimed:true})
        }
        if(data.action==='ack') {
          if(job?.claimed && job.id===data.id) job.finish(JSON.stringify(data.result??{success:false,error:'缺少执行结果'}))
          return send({})
        }
        send(await document(ctx,data))
      } catch(e) {
        send({code:e.code,error: ['FS_ALREADY_EXISTS','FS_STALE_VERSION'].includes(e.code)
          ? '文件已存在或版本已变化，未覆盖。用 open 打开已有文件或另选新文件名，禁止删除重建。'
          : '操作失败，请检查工作区路径、权限与格式（UTF-8，最多 1 MiB）。'})
      }
    }
  }))
}
