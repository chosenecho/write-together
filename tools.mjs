import {defineTool} from '@deepseek-ai/dsh-tools'
import {nativeBridge} from './native.mjs'


export const name = 'dsh-writing'
export const inject = ['typert','storageDomain','workspaceFiles','fs','workingDirectory','tools','sessions','agents','systemPrompt']

const actions = ['open','create','copy','state','reveal','undo','redo','close']

export function apply(ctx,service) {
  ctx.systemPrompt.section({name:'dsh-writing-guidance',order:620,text:
    'Use writing_editor for manuscripts. Keep discussion read-only. Create a complete draft unless asked for a blank one. Use state to check saved and dirty status without writing. If saved, use the DSH command line to copy the disk file with no-overwrite semantics (e.g. .NET File.Copy with overwrite=false). Recheck state for new edits before opening the destination. Then use open(path) for the copy. If dirty, use copy(path) to save the current manuscript without overwriting the original. Show requested text with reveal. Use reveal(mode) for source or formatted Markdown. '+
    'For undo or redo, call writing_editor undo/redo once per AI turn, including after toolbar actions. Never reconstruct history with file edits. '+
    'Use state for file_path and selection (UTF-16 [start,end), LF, no BOM). Locate with grep on that path, verify with read. For truncated lines read only the needed range via pwsh or bash with the literal quoted file_path. '+
    'Use native edit, write or apply_patch. Disambiguate repeats by context. Preserve unrelated text and Markdown. '+
    'On confirmed stale or unmatched edits with no write, reread and continue in this turn. Ask only if intent remains unclear. '+
    'If saving failed or a write is unconfirmed, stop and report it. A saved background draft is complete even when visible=false. Report its path. Never retry or poll for display. For background edits use state, read and native edits directly, without open or reveal. Only on a later explicit display request, reopen with open without writing again.'})
  const failed=new WeakSet(), reopen=new WeakMap()
  ctx.systemPrompt.context({name:'dsh-writing-view',order:520,interpolate:false,text:({session})=>service.context(session?.id)})
  const bridge=nativeBridge(ctx,(sid,args,owner,signal)=>service.execute(sid,args,{signal}),service.active,session=>failed.add(session))
  ctx.on('tools/execute',async(exec,next)=>{
    const sid=exec.agent?.session?.id
    if(sid && service.has(sid))await service.load(sid)
    return bridge(exec,next)
  })
  const calls = new WeakMap()
  ctx.on('session/event',(session,event)=>{
    if(event.type==='turn/start'||event.type==='turn/end') {
      service.turn(session.id,event.type==='turn/start')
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
        // A missed reveal changes no file. Keep native version checks active
        // without treating it as an uncertain write for the rest of the turn.
        ok=!msg.isError && (result.success===true || (result.displayOnly===true && result.displayFailed===true && result.saved===true))
        if(!msg.isError && result.displayFailed && result.saved && result.path && !failed.has(session))reopen.set(session,result.path)
      } catch {}
      if(!ok)failed.add(session)
    }
  })
  ctx.on('tools/pre-execute',async(exec,next)=>{
    const session=exec.agent?.session
    if(session && failed.has(session) &&
        /^(?:cua_run_code|run_code|code|bash|shell|pwsh|powershell|exec_command|apply_patch|str_replace_editor|write_file|edit_file|write|edit|mcp__.*__call_tool)$/i.test(exec.name))
      return {kind:'deny',reason:'写作编辑器未确认。停止并报告，禁止用代码或其他工具代写文稿。'}
    return next()
  })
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
    async execute(args,{agent,signal,callId,toolCallId}) {
      if(!actions.includes(args?.action))return JSON.stringify({success:false,error:'不支持的编辑器操作'})
      const sid = agent?.session?.id
      if(failed.has(agent?.session) && ['create','copy','open','close','undo','redo'].includes(args.action)){
        if(args.action!=='open' || !args.path || args.path!==reopen.get(agent.session))return '上次操作失败，请停止并报告'
        args={...args,reopenOnly:true}
      }
      try {
        const result=await service.execute(sid,args,{signal,id:callId??toolCallId,tool:true})
        if(result.displayFailed && result.saved){
          const displayOnly=args.action==='reveal'
          const displayNotice=args.action==='open'||displayOnly
            ? '当前未展示，不要重试展示或轮询。若用户要求改稿，请直接读取文件后继续原生修改。'
            : '文件已保存，当前未展示。请报告路径，不要重试展示、轮询或重复写入。'
          return JSON.stringify({...result,displayOnly,displayNotice})
        }
        return JSON.stringify(result)
      } catch(e){return JSON.stringify({success:false,error:e.message})}
    }
  })))
}
