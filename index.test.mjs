import {Manuscripts} from './service.mjs'
import {fixture,localScope} from './tests/helpers/workspace.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-tools') {
      return {url: new URL('./tests/helpers/dsh-tools-stub.mjs', import.meta.url).href, shortCircuit: true}
    }
    return nextResolve(specifier, context)
  },
})
const plugin = await import('./tools.mjs')

function load(overrides = {}) {
  const tools = [], routes = [], sections = [], contexts = [], hooks = new Map(), cleanups = []
  const ctx = {
    systemPrompt: {section: s => sections.push(s), context: c => contexts.push(c)},
    on(event, handler) {
      hooks.set(event, [...(hooks.get(event) ?? []), handler])
    },
    effect(setup) {
      const cleanup = setup()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    tools: {register(tool) {tools.push(tool); return () => {}}},
    webServer: {register(route) {routes.push(route); return () => {}}},
    ...overrides,
  }
  const service=new Manuscripts(ctx,overrides.table??new Map())
  plugin.apply(ctx,service)
  return {service,ctx, tools, routes, sections, contexts, hooks, cleanups}
}

test('apply 常驻注册唯一的 writing_editor、写作提示与视图上下文', () => {
  assert.equal(plugin.name, 'dsh-writing-together')
  for (const service of ['typert','storageDomain', 'workspaceFiles', 'fs', 'workingDirectory', 'tools', 'sessions', 'agents', 'systemPrompt'])
    assert.ok(plugin.inject.includes(service), service)

  const {tools, sections, contexts} = load()
  assert.equal(tools.length, 1)
  const tool = tools[0]
  assert.equal(tool.name, 'writing_editor')
  assert.equal(tool.host, 'independent')
  assert.deepEqual(tool.parameters.action.enum, ['open', 'create', 'copy', 'save', 'state', 'reveal', 'undo', 'redo', 'close'])
  assert.equal(tool.parameters.action.required, true)
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['action', 'document_id', 'mode', 'name', 'occurrence', 'paragraph', 'path', 'query', 'separate', 'target', 'text'])
  assert.match(tool.description, /without overwriting/)
  assert.match(tool.description, /one turn of AI edits/)
  assert.match(tool.description, /file_path/)
  assert.equal(tool.output.schema.type, 'string')
  assert.deepEqual(tool.output.render(null, '结果'), [{type: 'text', text: '结果'}])
  assert.equal(typeof tool.execute, 'function')

  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'dsh-writing-guidance')
  assert.equal(sections[0].order, 620)
  assert.equal(sections[0].complete, undefined)
  const guidance = sections[0].text
  assert.deepEqual(tool.parameters.mode.enum,['source','formatted'])
  assert.match(guidance,/no.overwrite|overwrite.*destination/i)
  assert.match(guidance, /discussion read-only/)
  for(const fact of ['saved and dirty','copy(path)','undo/redo','file_path','document_id','UTF-16','unconfirmed','visible=false'])
    assert.ok(guidance.includes(fact),fact)
  assert.doesNotMatch(guidance,/grep.*read.*edit|pwsh.*bash/)
  assert.doesNotMatch(guidance + JSON.stringify(tool.parameters) + tool.description, /longText|replace|documentTarget/i)

  assert.equal(contexts.length, 1)
  const view = contexts[0]
  assert.equal(view.name, 'dsh-writing-view')
  assert.equal(view.order, 520)
  assert.equal(view.interpolate, false)
  assert.equal(view.text({session: {id: 's'}}), '')
})

test('编辑器出错后仍允许同轮操作独立稿件，直接调用与嵌套调用均无全局封锁',async()=>{
  const {hooks,tools,service}=load(),agent={session:{id:'s'}}
  const event=(type,data={})=>hooks.get('session/event')[0](agent.session,{type,data})
  assert.equal(hooks.has('tools/pre-execute'),false)
  const routed=[]
  service.route=async(_,args)=>{
    routed.push(args.path)
    if(args.path==='a.md')throw Error('文件已存在')
    return {success:true,path:args.path}
  }
  for(const nested of [true,false]){
    event('turn/start')
    const invoke=async path=>tools[0].execute({action:'create',path,text:'text'},{agent})
    event('tool/call',{name:'writing_editor',callId:'a'})
    const value=await invoke('a.md')
    assert.deepEqual(JSON.parse(value),{success:false,error:'文件已存在'})
    if(nested){
      for(const handler of hooks.get('tools/result')??[])handler({agent,parent:{},name:'writing_editor'},{value,isError:true})
    }else event('tool/result',{message:{toolCallId:'a',isError:true,content:[{text:value}]}})
    assert.deepEqual(JSON.parse(await invoke('b.md')),{success:true,path:'b.md'})
    event('turn/end')
  }
  assert.deepEqual(routed,['a.md','b.md','a.md','b.md'])
})

test('补名和仅展示失败保留原始回执，不伪报写入成功',async()=>{
  const {tools,service}=load(),agent={session:{id:'s'}}
  for(const result of [{success:false,saved:false,needs_name:true},{success:false,displayFailed:true,saved:true,path:'a.md'}]){
    service.route=async()=>result
    const actual=JSON.parse(await tools[0].execute({action:'reveal'},{agent}))
    for(const [key,value] of Object.entries(result))assert.equal(actual[key],value)
    if(result.saved)assert.equal(actual.displayOnly,true)
  }
})

test('写作失败后终端和其他插件工具仍交还宿主执行',async()=>{
  const {hooks,tools,service}=load(),agent={session:{id:'s'}}
  service.route=async()=>{throw Error('保存未确认')}
  const failed=await tools[0].execute({action:'save',name:'a.md'},{agent})
  assert.equal(JSON.parse(failed).success,false)
  for(const name of ['run_code','pwsh','bash','write','edit','apply_patch','mcp__other__call_tool']){
    let count=0
    const exec={name,agent,arguments:{}}
    for(const handler of hooks.get('tools/pre-execute')??[])assert.equal(await handler(exec,async()=>true),true)
    await hooks.get('tools/execute')[0](exec,async()=>{count++})
    assert.equal(count,1,name)
  }
})

function setup(){
  const {ctx,control}=fixture()
  const table=new Map()
  table.put=(k,v)=>table.set(k,structuredClone(v))
  ctx.table=table
  ctx.workspaceFiles.scopeOf=id=>['s','b'].includes(id)?localScope(id):undefined
  const host=load(ctx)
  const session={id:'s'}
  const run=async(action,args={},id=crypto.randomUUID(),signal)=>JSON.parse(await host.tools[0].execute({action,...args},{agent:{session},signal,callId:id}))
  const rpc=(action,args={})=>host.service.request({sessionId:'s',action,owner:'one',id:crypto.randomUUID(),...args})
  const disk=(path='a.md')=>control.files.get('/work/'+path)?.text
  return {...host,control,session,run,rpc,disk,table}
}

test('会话目录和文件目录在解析文件前拒绝无效的 RC1 工作区',async()=>{
  const {ctx,rpc}=setup()
  ctx.fs.resolve=()=>assert.fail('不能解析文件路径')
  for(const scope of [
    undefined, {sessionId:'s',workspaceRoot:'/work'}, localScope('b'),
    {sessionId:'s',roots:[]},
    {sessionId:'s',roots:[{host:{kind:'remote'},rootDir:'/work'}]},
    {sessionId:'s',roots:[{rootDir:'/work'}]},
    localScope('s',''), localScope('s','relative'), localScope('s','/work\0bad')
  ]){
    ctx.workspaceFiles.scopeOf=()=>scope
    await assert.rejects(rpc('directory'),/工作区不可用/)
    await assert.rejects(rpc('catalog'),/^Error: scope$/)
  }
})

test('远端原生操作不恢复本地文稿，沿用宿主执行结果',async()=>{
  const {service,hooks,session}=setup()
  const calls=[]
  service.prepareNative=sid=>calls.push(sid)
  const exec={agent:{session},name:'read',host:{id:'remote'},arguments:{file_path:'a.md'}}
  const result={value:'remote'}
  assert.equal(await hooks.get('tools/execute')[0](exec,async()=>{calls.push('next');return result}),result)
  assert.deepEqual(calls,['next'])
})

test('无页面创建、查询、另存、重发与关闭不需要客户端接单',async()=>{
  const {run,control,disk,rpc}=setup()
  const args={path:'a.md',text:'底稿'}
  const result=await run('create',args,'once')
  assert.equal(result.success,true)
  assert.equal(result.visible,false)
  assert.equal(result.saved,true)
  assert.match(result.displayNotice,/已保存.*未展示.*不要重试/)
  assert.deepEqual(await run('create',args,'once'),result)
  assert.equal(control.stats.writes.length,1)
  assert.equal((await run('state')).selectionAvailable,false)
  const {revision}=await rpc('snapshot')
  await rpc('edit',{revision,text:'手稿'})
  assert.equal((await run('state')).saved,false)
  const copy=await run('copy',{path:'b.md'})
  assert.equal(copy.saved,true)
  assert.equal(disk(),'底稿')
  assert.equal(disk('b.md'),'手稿')
  const hidden=await run('reveal',{paragraph:1,document_id:copy.document_id})
  assert.equal(hidden.success,false)
  assert.equal(hidden.displayOnly,true)
  assert.equal((await run('close',{document_id:copy.document_id})).visible,false)
  assert.equal((await run('open',{path:'a.md'})).path,'a.md')
  assert.equal((await run('nativeBegin')).success,false)
})

test('订阅先快照，切会话不影响 A，拒绝跨工作区、旧版本和重复编辑',async()=>{
  const {service,run,rpc,contexts}=setup()
  await run('create',{path:'a.md',text:'甲'})
  const ac=new AbortController()
  const it=service.watch({sessionId:'s',owner:'one'},ac.signal)
  const {value:first}=await it.next()
  assert.equal(first.state.text,'甲')
  await rpc('view',{revision:first.revision,selection:[0,1],visible:true})
  assert.match(contexts[0].text({session:{id:'s'}}),/selection/)
  assert.equal((await run('state')).excerpt,'甲')
  await service.execute('b',{action:'create',path:'b.md',text:'乙'})
  const edit={revision:first.revision,id:'edit',text:'新甲'}
  const r=await rpc('edit',edit)
  assert.deepEqual(await rpc('edit',edit),r)
  await assert.rejects(rpc('edit',{...edit,id:'other',owner:'two',text:'冲突'}),{code:'FS_STALE_VERSION'})
  const {value:next}=await it.next()
  assert.equal(next.state.text,'新甲')
  assert.ok(next.seq>first.seq)
  assert.equal((await service.load('b')).m.snapshot().text,'乙')
  const done=it.next()
  ac.abort()
  assert.equal((await done).done,true)
  assert.equal((await service.load('s')).views.size,0)
  await assert.rejects(rpc('snapshot',{sessionId:'other'}))
  await assert.rejects(rpc('nativeBegin'))
  await service.dispose()
})

test('组词中断暂停受影响操作，恢复后提交，重启时核对未保存内容和磁盘冲突',async()=>{
  const {ctx,table,run,rpc,control,disk,service}=setup()
  await run('create',{path:'a.md',text:'原文'})
  const {revision}=await rpc('snapshot')
  await rpc('pending',{revision,value:true})
  assert.equal((await run('state')).dirty,true)
  await assert.rejects(service.execute('s',{action:'nativeBegin',path:'a.md'}),/输入尚未同步/)
  await rpc('edit',{revision,text:'输入'})
  await service.dispose()
  const restart=new Manuscripts(ctx,table)
  assert.equal((await restart.load('s')).m.snapshot().text,'输入')
  assert.equal(disk(),'原文')
  await restart.dispose()
  control.put('/work/a.md','外部修改')
  const conflict=new Manuscripts(ctx,table)
  const m=(await conflict.load('s')).m
  assert.equal(m.snapshot().nativeConflict,true)
  assert.equal(await m.save(),false)
  assert.equal(disk(),'外部修改')
})

test('提交前取消不落盘，拒绝切稿后的旧操作',async()=>{
  const {run,rpc,disk,service}=setup()
  const args={path:'a.md',text:'原文'}
  assert.equal((await run('create',args,'cancel',AbortSignal.abort())).success,false)
  assert.equal(disk(),undefined)
  await run('create',args)
  const {revision}=await rpc('snapshot')
  const second=await run('create',{path:'b.md',text:'新稿'})
  assert.ok(second.document_id)
  await assert.rejects(rpc('edit',{documentId:second.document_id,revision,text:'旧稿'}),{code:'FS_STALE_VERSION'})
  assert.equal((await service.execute('s',{action:'nativeBegin',documentId:second.document_id,path:'a.md'})).success,false)
  assert.equal(disk(),'原文')
  assert.equal(disk('b.md'),'新稿')
})

for(const name of ['write','edit','apply_patch'])test(name+' 无页面拒绝过期版本，重读、整轮修改和撤销保留手改',async()=>{
  const {session,run,rpc,disk,hooks,control}=setup()
  const path='a.md',file='/work/a.md'
  await run('create',{path,text:'原文'})
  const invoke=(name,fn)=>hooks.get('tools/execute')[0]({agent:{session},name,arguments:{file_path:path,input:'*** Update File: a.md'},token:Symbol()},fn)
  const execute=async(name,text)=>{
    const exec={agent:{session},name,arguments:{file_path:path,input:'*** Update File: a.md'},token:Symbol()}
    await hooks.get('tools/execute')[0](exec,async()=>{
      const version=text?control.put(file,text):control.files.get(file).version
      hooks.get('fs/observed')[0](file,{kind:'present',version},exec)
      return {isError:false}
    })
  }
  await assert.rejects(invoke(name,()=>assert.fail('missing observation')),/reread/)
  await execute('read')
  const {revision}=await rpc('snapshot')
  await rpc('edit',{revision,text:'原文新增'})
  await assert.rejects(invoke(name,()=>assert.fail('stale')),/reread/)
  assert.equal(disk(),'原文新增')
  await execute('read')
  await execute(name,'改稿新增')
  assert.equal(disk(),'改稿新增')
  assert.equal((await run('undo')).success,true)
  assert.equal(disk(),'原文新增')
  assert.equal((await run('redo')).success,true)
  assert.equal(disk(),'改稿新增')
})

test('切换目标后拒绝旧轮的撤销、关闭和写入，后台创建仅在视图未关闭时恢复',async()=>{
  const {service,run,rpc,disk}=setup()
  await run('create',{path:'a.md',text:'原文'})
  const first=service.watch({sessionId:'s',owner:'one'},new AbortController().signal)
  const {value}=await first.next()
  assert.equal(value.resume,true)
  await first.return()
  service.turn('s',true)
  await rpc('create',{revision:value.revision,path:'b.md',text:'新稿'})
  for(const action of ['undo','close','create']){
    const r=await run(action,{path:'c.md',text:'旧请求'})
    assert.equal(r.success,false)
  }
  assert.equal(disk('c.md'),undefined)
  service.turn('s',false)
  await run('close')
  await run('create',{path:'c.md',text:'另写'})
  const next=service.watch({sessionId:'s',owner:'two'},new AbortController().signal)
  assert.equal((await next.next()).value.resume,false)
  await next.return()
})

test('跨会话路径别名不能绕开未同步稿，也不影响无关文稿',async()=>{
  const {run,rpc,service,hooks,session,disk}=setup()
  await run('create',{path:'a.md',text:'原文'})
  await service.execute('b',{action:'open',path:'./a.md'})
  const {revision}=await rpc('snapshot',{sessionId:'b'})
  await rpc('edit',{sessionId:'b',revision,text:'手改'})
  const execute=path=>hooks.get('tools/execute')[0]({agent:{session},name:'read',arguments:{file_path:path}},async()=>({value:'ok'}))
  await assert.rejects(execute('a.md'),/未同步/)
  assert.equal((await execute('other.md')).value,'ok')
  assert.equal(disk(),'原文')
})

test('等待在线组词完成，随后原生读取先保存新输入',async()=>{
  const {run,service,rpc,disk}=setup()
  await run('create',{path:'a.md',text:'原文'})
  const it=service.watch({sessionId:'s',owner:'one'},new AbortController().signal)
  const {value:{revision}}=await it.next()
  await rpc('pending',{value:true,revision})
  const job=service.execute('s',{action:'nativeBegin',id:'read',reading:true,path:'a.md'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(disk(),'原文')
  await rpc('edit',{revision,text:'组词完成'})
  assert.equal((await job).success,true)
  assert.equal(disk(),'组词完成')
  await service.execute('s',{action:'nativeEnd',id:'read'})
  await it.return()
})

test('域存储失败时阻止新建，落盘后丢记录也不重放',async()=>{
  const {run,table,disk,control}=setup()
  const put=table.put
  table.put=()=>{throw Error('storage unavailable')}
  const args={path:'a.md',text:'原文'}
  assert.equal((await run('create',args)).success,false)
  assert.equal(disk(),undefined)
  table.put=(k,v)=>{if(!v.pending)throw Error('lost receipt');put(k,v)}
  const result=await run('create',args,'retry')
  assert.equal(result.saved,true)
  assert.equal(result.success,false)
  assert.equal(disk(),'原文')
  assert.deepEqual(await run('create',args,'retry'),result)
  assert.equal(control.stats.writes.length,1)
})

test('接近 1 MiB 的手稿订阅释放后无后台轮询，恢复记录只在脏稿时保存正文',async t=>{
  const {service,table,run,rpc,control}=setup()
  const base='文'.repeat(349500)
  const start=performance.now(),heap=process.memoryUsage().heapUsed
  await run('create',{path:'a.md',text:base})
  assert.equal(table.get('s').draft,undefined)
  for(let i=0;i<8;i++){
    const it=service.watch({sessionId:'s',owner:'one'},new AbortController().signal)
    const {value:{revision}}=await it.next()
    const {revision:rev}=await rpc('edit',{revision,text:base+i})
    assert.equal(table.get('s').draft,base+i)
    await rpc('save',{revision:rev})
    assert.equal(table.get('s').draft,undefined)
    await it.return()
  }
  assert.equal((await service.load('s')).views.size,0)
  const reads=control.stats.readBytes
  await new Promise(resolve=>setTimeout(resolve,950))
  assert.equal(control.stats.readBytes,reads)
  t.diagnostic(JSON.stringify({elapsedMs:performance.now()-start-950,writes:control.stats.writes.length,
    bytes:control.stats.writes.reduce((n,w)=>n+Buffer.byteLength(w.text),0),heapDelta:process.memoryUsage().heapUsed-heap}))
})

test('W1 同名双引用交换前台稿和引用顺序，原生编辑只改请求路径',async t=>{
  const line='同一句。'
  for(const [source,target,title] of [
    ['散文','投稿','春天'],['散文，初稿','投稿','春天'],['散文','投稿，终稿','春天'],
    ['散文','投稿','投稿'],['散文','投稿','投']
  ])for(const focus of [0,1])for(const order of [[0,1],[1,0]]){
    const paths=[source+'/'+title+'.md',target+'/'+title+'.md']
    const {service,rpc,run,disk,hooks,control,session}=setup()
    t.after(()=>service.dispose())
    const docs=[]
    for(const [i,path] of paths.entries()){
      control.put('/work/'+path,line+'\n尾段'+i)
      docs.push(await rpc('openDocument',{path}))
    }
    const quotes=order.map(i=>'> 《'+paths[i]+'》 · '+line+'\n> [写作引用 '+docs[i].documentId+' '+docs[i].revision+' 0-4]').join('\n')
    await rpc('submitted',{rpcId:'pair',targetId:docs[focus].documentId})
    service.turn('s',true)
    service.message('s',{source:{rpcId:'pair'},content:[{text:quotes+'\n参考'+source+'版的语气，只改'+target+'版这一段。'}]})
    const state=await run('state')
    const invoke=(name,path)=>{
      const exec={agent:{session},name,arguments:{file_path:path},token:Symbol()}
      return hooks.get('tools/execute')[0](exec,async()=>{
        const file='/work/'+path
        const version=name==='read'?control.files.get(file).version:control.put(file,disk(path).replace(line,'修改。'))
        hooks.get('fs/observed')[0](file,{kind:'present',version},exec)
        return {isError:false}
      })
    }
    for(const path of paths)await invoke('read',path)
    assert.equal(state.active_document_id,docs[focus].documentId)
    assert.equal(state.path,paths[focus])
    assert.deepEqual(state.references.map(q=>q.id),order.map(i=>docs[i].documentId))
    await invoke('edit',paths[1])
    assert.deepEqual(paths.map(path=>disk(path)),[line+'\n尾段0','修改。\n尾段1'])
    const after=await run('state')
    assert.equal(after.active_document_id,docs[focus].documentId)
    assert.deepEqual(after.references,state.references)
    await assert.rejects(service.guard('s',['/work/'+paths[1]]),/重新选择原文/)
    await service.guard('s',['/work/'+paths[0]])
    const selected={document_id:docs[1].documentId}
    assert.equal((await run('undo',selected)).success,true)
    assert.deepEqual(paths.map(path=>disk(path)),[line+'\n尾段0',line+'\n尾段1'])
    assert.equal((await run('redo',selected)).success,true)
    assert.deepEqual(paths.map(path=>disk(path)),[line+'\n尾段0','修改。\n尾段1'])
  }
})

test('W1 多文件补丁缺少任一读取版本时整体拒绝，读齐后按路径派发',async t=>{
  const {service,hooks,control,rpc,session}=setup()
  t.after(()=>service.dispose())
  const paths=['散文/春天.md','投稿/春天.md']
  for(const path of paths)control.put('/work/'+path,'同一句。\n尾段')
  const docs=[]
  for(const path of paths)docs.push(await rpc('openDocument',{path}))
  const quote=d=>'> 《'+d.state.path+'》 · 同一句。\n> [写作引用 '+d.documentId+' '+d.revision+' 0-4]'
  await rpc('submitted',{rpcId:'pair',targetId:docs[1].documentId})
  service.turn('s',true)
  service.message('s',{source:{rpcId:'pair'},content:[{text:quote(docs[0])+'\n'+quote(docs[1])+'\n参考散文版的语气，只改投稿版这一段。'}]})
  const input='*** Begin Patch\n*** Update File: 投稿/春天.md\n@@\n-尾段\n+改\n*** Update File: 散文/春天.md\n@@\n-尾段\n+改\n*** End Patch'
  const exec={agent:{session},name:'apply_patch',arguments:{input},token:Symbol()}
  let dispatched=0
  const execute=hooks.get('tools/execute')[0]
  const observe=(path,call,version)=>hooks.get('fs/observed')[0]('/work/'+path,{kind:'present',version},call)
  const read=async path=>{
    const call={agent:{session},name:'read',arguments:{file_path:path},token:Symbol()}
    await execute(call,async()=>{
      observe(path,call,control.files.get('/work/'+path).version)
      return {isError:false}
    })
  }
  await read(paths[1])
  await assert.rejects(execute(exec,async()=>{dispatched++;return {isError:false}}),/reread/)
  assert.equal(dispatched,0)
  assert.equal(control.stats.writes.length,0)
  assert.deepEqual(paths.map(path=>control.files.get('/work/'+path).text),['同一句。\n尾段','同一句。\n尾段'])
  await read(paths[0])
  const retry={...exec,token:Symbol()}
  await execute(retry,async()=>{
    dispatched++
    for(const path of paths)observe(path,retry,control.put('/work/'+path,'同一句。\n改'))
    return {isError:false}
  })
  assert.equal(dispatched,1)
  for(const [i,path] of paths.entries()){
    assert.equal(control.files.get('/work/'+path).text,'同一句。\n改')
    assert.equal((await rpc('snapshot',{documentId:docs[i].documentId})).state.text,'同一句。\n改')
  }
  service.turn('s',false)
})

test('重启后旧版首稿丢失不影响独立终端命令和乙稿原生读写，原路径仍需核对',async t=>{
  const {service,ctx,run,control,rpc,session}=setup()
  await run('create',{path:'a.md',text:'甲'})
  control.put('/work/b.md','乙')
  await rpc('openDocument',{path:'b.md'})
  await service.dispose()
  control.files.delete('/work/a.md')
  const host=load({fs:ctx.fs,workspaceFiles:ctx.workspaceFiles,workingDirectory:ctx.workingDirectory,table:ctx.table})
  t.after(()=>host.service.dispose())
  const execute=nativeFile(host,control,session)
  for(const name of ['pwsh','bash'])assert.equal((await execute(name,{command:'echo hello'})).value,'ran')
  assert.equal((await execute('read',{file_path:'b.md'})).value,'ran')
  await assert.rejects(execute('read',{file_path:'a.md'}),/无法恢复/)
  assert.equal((await execute('edit',{file_path:'b.md'})).value,'ran')
  assert.equal(control.files.get('/work/b.md').text,'新乙')
  const route=args=>host.service.route('s',args,{tool:true})
  const reopened=await route({action:'open',path:'b.md'})
  assert.equal(reopened.path,'b.md')
  assert.equal(reopened.visible,false)
  const created=await route({action:'create',path:'c.md',text:'丙',separate:true})
  assert.equal(created.saved,true)
  assert.equal(created.visible,false)
  assert.equal(control.files.get('/work/c.md').text,'丙')
  assert.equal(control.files.has('/work/a.md'),false)
})

test('重启后改名稿已关闭且无活动窗口，旧路径仍不能写入',async t=>{
  const {service,ctx,control,rpc,session,table}=setup()
  control.put('/work/新.md','正文')
  await rpc('openDocument',{path:'新.md'})
  await service.dispose()
  const [record,row]=[...table].find(([,v])=>v.path==='新.md')
  table.set(record,{...row,hidden:true,previous:'旧.md'})
  const host=load({fs:ctx.fs,workspaceFiles:ctx.workspaceFiles,workingDirectory:ctx.workingDirectory,table})
  t.after(()=>host.service.dispose())
  assert.equal(host.service.active.size,0)
  const exec={name:'write',agent:{session},arguments:{file_path:'旧.md',content:'迟到'},token:Symbol()}
  await assert.rejects(host.hooks.get('tools/execute')[0](exec,async()=>assert.fail('old path')),/文件名已变化/)
  assert.equal(control.files.has('/work/旧.md'),false)
  assert.equal(control.files.get('/work/新.md').text,'正文')
})

test('改名落盘后回执中断，重启直接编辑新路径仍先恢复并核对读取版本',async t=>{
  const {service,ctx,control,rpc,session,table}=setup()
  ctx.fs.deleteFile=async file=>{control.files.delete(file)}
  control.put('/work/旧.md','原稿')
  const {documentId,revision}=await rpc('openDocument',{path:'旧.md'})
  const put=table.put
  table.put=async(k,v)=>{if(!v.pending)throw Error('interrupted');return put(k,v)}
  await assert.rejects(rpc('rename',{documentId,revision,name:'新'}),/恢复记录/)
  table.put=put
  await service.dispose()
  const host=load({fs:ctx.fs,workspaceFiles:ctx.workspaceFiles,workingDirectory:ctx.workingDirectory,table})
  t.after(()=>host.service.dispose())
  const exec={name:'edit',agent:{session},arguments:{file_path:'新.md'},token:Symbol()}
  assert.equal(host.service.active.size,0)
  await assert.rejects(host.hooks.get('tools/execute')[0](exec,async()=>assert.fail('missing read')),/reread/)
  const restored=await host.service.request({sessionId:'s',action:'snapshot',documentId})
  assert.equal(restored.state.path,'新.md')
  assert.equal(control.files.get('/work/新.md').text,'原稿')
  assert.equal(control.files.has('/work/旧.md'),false)
})

test('重启后没有活动窗口，原生写入不能占用未落盘稿件的首次保存路径',async t=>{
  const {service,ctx,control,rpc,session,run}=setup()
  await run('create',{path:'甲.md',text:'甲'})
  await rpc('newDraft',{name:'乙',extension:'.md'})
  await service.dispose()
  const host=load({fs:ctx.fs,workspaceFiles:ctx.workspaceFiles,workingDirectory:ctx.workingDirectory,table:ctx.table})
  t.after(()=>host.service.dispose())
  const write=file_path=>host.hooks.get('tools/execute')[0]({name:'write',agent:{session},arguments:{file_path,content:'内容'},token:Symbol()},async()=>({value:'ran'}))
  assert.equal(host.service.active.size,0)
  await assert.rejects(write('乙.md'),/保存状态/)
  assert.equal(control.files.has('/work/乙.md'),false)
  assert.equal((await write('其他文件.md')).value,'ran')
  assert.equal(control.files.get('/work/甲.md').text,'甲')
})

function nativeFile(host,control,session){
  return (name,args)=>{
    const exec={name,agent:{session},arguments:args,token:Symbol()}
    return host.hooks.get('tools/execute')[0](exec,async()=>{
      if(['a.md','b.md'].includes(args.file_path)){
        const file='/work/'+args.file_path
        const version=name==='edit'?control.put(file,'新乙'):control.files.get(file).version
        host.hooks.get('fs/observed')[0](file,{kind:'present',version},exec)
      }
      return {value:'ran'}
    })
  }
}

test('重启后原生编辑已关闭的乙稿必须先读版本，重读后可以继续',async t=>{
  const {service,ctx,control,rpc,session,run}=setup()
  await run('create',{path:'a.md',text:'甲'})
  control.put('/work/b.md','乙')
  const {documentId,revision}=await rpc('openDocument',{path:'b.md'})
  await rpc('hide',{documentId,revision})
  assert.equal((await rpc('directory')).documents.find(d=>d.id===documentId).hidden,true)
  await service.dispose()
  const host=load({fs:ctx.fs,workspaceFiles:ctx.workspaceFiles,workingDirectory:ctx.workingDirectory,table:ctx.table})
  t.after(()=>host.service.dispose())
  const execute=nativeFile(host,control,session)
  const args={file_path:'b.md'}
  await assert.rejects(execute('edit',args),/reread/)
  assert.equal(control.files.get('/work/b.md').text,'乙')
  await execute('read',args)
  assert.equal((await execute('edit',args)).value,'ran')
  assert.equal(control.files.get('/work/b.md').text,'新乙')
  assert.equal(control.files.get('/work/a.md').text,'甲')
})

for(const order of [['a.md','b.md'],['b.md','a.md']])test('重启后分别读取甲乙不影响另一稿版本 '+order.join(','),async t=>{
  const {service,ctx,control,rpc,session,run}=setup()
  await run('create',{path:'a.md',text:'甲'})
  control.put('/work/b.md','乙')
  await rpc('openDocument',{path:'b.md'})
  await service.dispose()
  const host=load({fs:ctx.fs,workspaceFiles:ctx.workspaceFiles,workingDirectory:ctx.workingDirectory,table:ctx.table})
  t.after(()=>host.service.dispose())
  const execute=nativeFile(host,control,session)
  for(const file_path of order)await execute('read',{file_path})
  assert.equal((await execute('edit',{file_path:'b.md'})).value,'ran')
  assert.equal(control.files.get('/work/b.md').text,'新乙')
  assert.equal(control.files.get('/work/a.md').text,'甲')
})
