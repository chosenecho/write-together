import test from 'node:test'
import {hash} from 'node:crypto'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,realpathSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,relative,isAbsolute,sep} from 'node:path'
import {panel} from './tests/product/panel.mjs'
import {setTimeout as delay} from 'node:timers/promises'
import {fixture} from './tests/helpers/workspace.mjs'
import {Manuscripts} from './service.mjs'
import {nativeBridge} from './native.mjs'
import {workspaceRoots,location} from './files.mjs'

function setup(t){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'write-roots-')))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const [A,B,C]=['A','B-extra','private'].map(name=>{
    const path=join(base,name)
    mkdirSync(path)
    return path
  })
  const {ctx,control,fs}=fixture()
  fs.resolve=(path,{cwd=base}={})=>resolve(cwd,path)
  fs.contains=(root,path)=>{const p=relative(root,path);return !!p&&!isAbsolute(p)&&!p.split(sep).includes('..')}
  fs.deleteFile=async(path,{version})=>{
    assert.equal(control.files.get(path).version,version)
    control.files.delete(path)
  }
  fs.listDir=root=>[...control.files.keys()].filter(path=>fs.contains(root,path))
    .map(target=>({target,type:'file',name:relative(root,target)}))
  const resources=[A,B].map(path=>({kind:'dir',path}))
  const policy={mode:'workspace-write',sessionId:'s',workspaceRoot:A,additionalWritableRoots:[B,C]}
  const registry={resolveBySession:id=>id==='s'?{defaultEnvironmentId:'env'}:undefined,
    environments:new Map([['env',{resources}]])}
  ctx.get=name=>({sandboxPolicy:{resolve:()=>policy},workspaceRegistry:registry})[name]
  ctx.sessions={get:id=>({id})}
  ctx.workspaceFiles.scopeOf=sessionId=>({sessionId,roots:[{host:{kind:'local'},rootDir:policy.workspaceRoot}]})
  const table=new Map()
  table.put=table.set
  const service=new Manuscripts(ctx,table)
  t.after(()=>service.dispose())
  const rpc=(action,args)=>service.request({sessionId:'s',owner:'tab',action,id:crypto.randomUUID(),...args})
  const tool=(action,args)=>service.route('s',{action,...args},{tool:true})
  for(const root of [A,B])control.put(join(root,'x.md'),root===A?'A':'B')
  return {A,B,C,ctx,control,table,policy,resources,service,rpc,tool}
}

test('目录只取默认环境和会话授权的物理交集，拒绝私人路径、重定向和歧义写入',async t=>{
  const {A,B,C,ctx,control,resources,policy,rpc,tool}=setup(t)
  const alias=join(A,'alias')
  symlinkSync(C,alias,'junction')
  resources.push({kind:'dir',path:alias},{kind:'dir',path:join(A,'missing')})
  policy.additionalWritableRoots.push(alias)
  assert.deepEqual(await workspaceRoots(ctx,'s'),[A,B])
  assert.deepEqual((await tool('state')).roots,[A,B])
  assert.deepEqual((await rpc('catalog',{root:B})).paths,['x.md'])
  for(const args of [{path:'x.md'},{path:'B-extra/a.md'},{root:A,path:'B-extra/a.md'},
    {root:A,path:'B-extra\\file.md'},{root:A,path:join(B,'file.md')},{path:join(C,'file.md')}])
    await assert.rejects(tool('create',{...args,text:'wrong'}),/工作区/)
  assert.throws(()=>location([A,join(A,'nested')],undefined,join(A,'nested','x.md')))
  assert.equal(control.stats.writes.length,0)
  policy.additionalWritableRoots=[C]
  assert.deepEqual(await workspaceRoots(ctx,'s'),[A])
  await assert.rejects(rpc('newDraft',{root:B}))
  assert.equal((await tool('create',{path:'B-extra/late.md',text:'wrong'})).success,false)
  assert.equal(control.stats.writes.length,0)
})

test('工具同名稿按目录和 ID 隔离，原生读取只协调命中稿，跨目录仅另存',async t=>{
  const {A,B,ctx,control,resources,service,rpc,tool}=setup(t)
  const a=await tool('open',{root:A,path:'x.md'})
  const b=await tool('open',{path:join(B,'x.md')})
  assert.notEqual(a.document_id,b.document_id)
  assert.deepEqual((await tool('state')).documents.map(d=>d.root),[A,B])
  assert.equal((await tool('state',{document_id:b.document_id})).file_path,join(B,'x.md'))
  const events=[]
  const bridge=nativeBridge(ctx,async(_,args)=>{events.push(args.documentId);return {success:true}},service.active)
  await bridge({agent:{session:{id:'s'}},name:'read',arguments:{file_path:join(B,'x.md')}},()=>({}))
  assert.deepEqual(events,[b.document_id,b.document_id])
  for(const [name,args] of [['edit',{file_path:'x.md'}],['apply_patch',{input:
    '*** Begin Patch\n*** Update File: '+join(B,'x.md')+'\n*** Move to: '+join(A,'gone.md')+'\n*** End Patch'}]]){
    await assert.rejects(bridge({agent:{session:{id:'s'}},name,arguments:args},()=>assert.fail('must not dispatch')),/绝对|跨目录/)
  }
  resources.reverse()
  const documentId=b.document_id
  const {revision}=await rpc('snapshot',{documentId})
  const edit=await rpc('edit',{documentId,revision,text:'new B'})
  await assert.rejects(rpc('rename',{documentId,revision:edit.revision,root:A,name:'bad'}))
  const saved=await rpc('save',{documentId,revision:edit.revision})
  await rpc('rename',{documentId,revision:saved.revision,name:'renamed'})
  assert.equal(control.files.has(join(B,'x.md')),false)
  assert.equal(control.files.get(join(A,'x.md')).text,'A')
  const copy=await tool('copy',{document_id:documentId,root:A,path:'copy.md'})
  assert.notEqual(copy.document_id,documentId)
  assert.equal(control.files.get(join(A,'copy.md')).text,'new B')
  assert.equal(control.files.get(join(B,'renamed.md')).text,'new B')
  await tool('create',{path:join(B,'new.md'),text:'new'})
  assert.equal(control.files.get(join(B,'new.md')).text,'new')
})

test('只读可打开和暂存，失效后的输入保留，恢复授权后同名外改只触发本稿冲突',async t=>{
  const {A,B,ctx,control,policy,resources,table,rpc,tool}=setup(t)
  policy.mode='read-only'
  const {documentId,revision}=await rpc('openDocument',{root:B,path:'x.md'})
  const first=await rpc('edit',{documentId,revision,text:'draft'})
  const refused=await rpc('save',{documentId,revision:first.revision})
  assert.equal(refused.success,false)
  const removed=resources.pop()
  policy.mode='workspace-write'
  const last=await rpc('edit',{documentId,revision:first.revision,text:'latest'})
  await assert.rejects(rpc('save',{documentId,revision:last.revision}))
  assert.equal([...table.values()][0].draft,'latest')
  assert.deepEqual((await rpc('directory')).documents,[])
  await assert.rejects(tool('create',{path:'B-extra/late.md',text:'wrong'}),/工作区目录已移除/)
  resources.push(removed)
  control.put(join(B,'x.md'),'external')
  const restart=new Manuscripts(ctx,table)
  t.after(()=>restart.dispose())
  const recovered=(await restart.load('s',documentId)).m.snapshot()
  assert.equal(recovered.text,'latest')
  assert.equal(recovered.nativeConflict,true)
  assert.equal(control.files.get(join(A,'x.md')).text,'A')
  assert.equal(control.stats.writes.length,0)
})

test('新稿命名沿用所选目录，起始目录从环境移除或切换后禁止写旧稿',async t=>{
  const {A,B,policy,resources,control,rpc,tool}=setup(t)
  const {documentId,revision}=await rpc('newDraft',{root:B})
  const edit=await rpc('edit',{documentId,revision,text:'draft'})
  await rpc('save',{documentId,revision:edit.revision,name:'title'})
  assert.equal(control.files.get(join(B,'title.md')).text,'draft')
  assert.equal(control.files.has(join(A,'title.md')),false)
  resources.shift()
  await assert.rejects(tool('create',{root:A,path:'old.md',text:'wrong'}))
  policy.workspaceRoot=B
  await assert.rejects(rpc('snapshot',{documentId}),/工作区/)
  assert.equal(control.stats.writes.length,1)
})

test('面板选择额外目录后自动保存到该目录，另存副本可选起始目录',async t=>{
  const ws=setup(t),{A,B,control}=ws
  for(const root of [A,B])control.put(join(root,'note.txt'),root===A?'first':'second')
  const host=panel(t,ws),view=host.mount(host.add())
  async function wait(predicate){
    for(let i=0;i<400;i++){
      const found=view.render().find(predicate)
      if(found)return found
      await delay(5)
    }
    assert.fail(String(predicate)+' '+host.calls.map(c=>c.action))
  }
  const selector=await wait(n=>n.type==='select'&&n.value===A)
  selector.onChange({target:{value:B}})
  await wait(n=>n.type==='select'&&n.value===B)
  view.find(n=>n.role==='option'&&n.title==='note.txt').onClick()
  await wait(n=>n.type==='textarea'&&n.value==='second')
  view.type('revised')
  t.mock.timers.tick(600)
  await wait(()=>control.files.get(join(B,'note.txt')).text==='revised')
  assert.equal(control.files.get(join(A,'note.txt')).text,'first')
  view.click('更多')
  view.click('另存副本')
  const copy=await wait(n=>n.type==='select'&&n.value===B)
  assert.match(view.find(n=>n.type==='dialog').text,/来源文稿.*note.txt.*B-extra/)
  copy.onChange({target:{value:A}})
  assert.equal(view.find(n=>n.type==='select').value,A)
  assert.match(view.find(n=>n['data-writing-file']==='').text,/B-extra/)
  await view.click('另存副本')
  assert.equal(control.files.get(join(A,'note-副本.txt')).text,'revised')
  assert.equal(control.files.get(join(B,'note.txt')).text,'revised')
})

async function mountedB(t){
  const ws=setup(t),{A,B,control,rpc}=ws
  for(const dir of [A,B])control.put(join(dir,'第一章.txt'),dir===A?'原稿甲':'原稿乙')
  const {documentId}=await rpc('openDocument',{root:B,path:'第一章.txt'})
  const host=panel(t,ws),view=host.mount(host.add(documentId))
  async function until(predicate){
    for(let i=0;i<300;i++){
      const found=view.render().find(predicate)
      if(found)return found
      await delay(6)
    }
    assert.fail(String(predicate))
  }
  await until(n=>n.type==='textarea'&&n.value==='原稿乙')
  return {...ws,view,host,until,documentId}
}

test('自动保存已落盘而回执未到时，另存等待原回执再核对来源，不重复保存',async t=>{
  const {host,view,control,B,A,until}=await mountedB(t)
  const gate=Promise.withResolvers(),written=Promise.withResolvers()
  host.beforeReply=data=>{
    if(data.action==='save'){written.resolve();return gate.promise}
  }
  view.type('等待回执的草稿')
  t.mock.timers.tick(600)
  await written.promise
  assert.equal(control.files.get(join(B,'第一章.txt')).text,'等待回执的草稿')
  view.click('更多')
  view.click('另存副本')
  gate.resolve()
  await until(n=>n.type==='select'&&n.value===B)
  await view.click('另存副本')
  assert.equal(host.calls.filter(c=>c.action==='save').length,1)
  assert.equal(host.calls.filter(c=>c.action==='duplicate').length,1)
  assert.equal(control.files.get(join(B,'第一章-副本.txt')).text,'等待回执的草稿')
  assert.equal(control.files.get(join(A,'第一章.txt')).text,'原稿甲')
})

test('等待自动保存回执期间又编辑，停止本轮另存并保留新输入',async t=>{
  const {host,view,control,B,until}=await mountedB(t)
  const gate=Promise.withResolvers(),written=Promise.withResolvers()
  host.beforeReply=data=>{
    if(data.action==='save'){written.resolve();return gate.promise}
  }
  view.type('第一版')
  t.mock.timers.tick(600)
  await written.promise
  view.click('更多')
  view.click('另存副本')
  view.type('第二版')
  gate.resolve()
  await until(n=>n.role==='alert'&&n.text.includes('版本已变化'))
  assert.equal(view.body().value,'第二版')
  assert.equal(control.files.get(join(B,'第一章.txt')).text,'第一版')
  assert.equal(host.calls.some(c=>c.action==='duplicate'),false)
  t.mock.timers.tick(600)
  await until(()=>control.files.get(join(B,'第一章.txt')).text==='第二版')
})

test('多目录选稿从当前稿件所在目录开始，取消返回保留正文且不写盘',async t=>{
  const {view,B,control,until}=await mountedB(t)
  view.click('打开文稿')
  const select=await until(n=>n.type==='select'&&n.value===B)
  assert.equal(select.title,B)
  assert.equal(view.find(n=>n.type==='option'&&n.value===B).text,'B-extra')
  const library=view.find(n=>n.className==='kw-pane kw-library')
  library.onKeyDown({key:'Escape',nativeEvent:{},target:{tagName:'SELECT'},stopPropagation:()=>assert.fail('select owns Escape')})
  view.find(n=>n.type==='button'&&n.text.includes('返回')).onClick()
  assert.equal(view.body().value,'原稿乙')
  assert.equal(control.stats.writes.length,0)
})

test('只读拒绝保存后明确反馈，恢复权限后只写原目录',async t=>{
  const {view,A,B,control,policy,until}=await mountedB(t)
  policy.mode='read-only'
  view.type('用户修改')
  t.mock.timers.tick(650)
  await until(n=>n.id==='kw-error-s'&&n.text.includes('只读'))
  assert.equal(control.stats.writes.length,0)
  assert.equal(view.body().value,'用户修改')
  policy.mode='workspace-write'
  view.click('保存')
  await until(n=>n.id==='kw-error-s'&&n.text==='已保存')
  assert.equal(control.files.get(join(B,'第一章.txt')).text,'用户修改')
  assert.equal(control.files.get(join(A,'第一章.txt')).text,'原稿甲')
})

test('比较、丢弃和覆盖均显示受影响稿件，二次外改后禁止重复覆盖',async t=>{
  const {view,A,B,control,until}=await mountedB(t)
  view.type('手动改稿')
  control.put(join(B,'第一章.txt'),'磁盘一')
  t.mock.timers.tick(650)
  await until(n=>n.text==='比较版本'&&n.type==='button'&&!n.disabled)
  for(const item of ['比较版本','丢弃修改']){
    view.click(item)
    const info=await until(n=>n['data-writing-file']==='')
    assert.match(info.text,/第一章.txt.*B-extra/)
    view.click(item==='比较版本'?'返回编辑':'取消')
  }
  await view.click('恢复草稿')
  await until(n=>n.id==='kw-error-s'&&n.text==='未保存')
  view.click('保存草稿到文件')
  await until(n=>n.type==='button'&&n.text==='覆盖文件'&&!n.disabled)
  assert.match(view.find(n=>n.type==='dialog').text,/第一章.txt.*B-extra/)
  control.put(join(B,'第一章.txt'),'磁盘二')
  await view.click('覆盖文件')
  assert.equal(view.button('覆盖文件').disabled,true)
  view.click('取消')
  assert.equal(view.body().value,'手动改稿')
  assert.equal(control.files.get(join(B,'第一章.txt')).text,'磁盘二')
  assert.equal(control.files.get(join(A,'第一章.txt')).text,'原稿甲')
})

test('中断的跨目录另存重启后，查看目标按原记录打开副本，不创建或删除文件',async t=>{
  const ws=setup(t),{A,B,ctx,control,table,rpc}=ws
  control.put(join(B,'x.txt'),'B')
  const {documentId}=await rpc('openDocument',{root:B,path:'x.txt'})
  const record=[...table.keys()].find(k=>k.endsWith(documentId))
  table.set(record,{...table.get(record),pending:'副本.txt',pendingRoot:A,operation:'duplicate',intentHash:'unverified'})
  control.put(join(A,'副本.txt'),'目标稿')
  control.put(join(B,'副本.txt'),'另一份')
  const restarted=new Manuscripts(ctx,table)
  t.after(()=>restarted.dispose())
  const host=panel(t,{service:restarted}),view=host.mount(host.add(documentId))
  async function until(predicate){
    for(let i=0;i<300;i++){
      if(view.render().some(predicate))return
      await delay(6)
    }
    assert.fail(String(predicate))
  }
  await until(n=>n.type==='button'&&n.text==='查看目标')
  view.click('查看目标')
  await until(()=>host.calls.some(c=>c.action==='openDocument'))
  assert.equal(host.calls.find(c=>c.action==='openDocument').root,A)
  assert.equal(control.stats.writes.length,0)
  assert.equal(control.files.get(join(B,'x.txt')).text,'B')
  assert.equal(control.files.get(join(A,'副本.txt')).text,'目标稿')
  assert.equal(control.files.get(join(B,'副本.txt')).text,'另一份')
})

test('移除起始根后保留会话锚、隔离同名稿，重启只从日志恢复且明确另存一次',async t=>{
  const {A,B,ctx,resources,rpc,tool,table,control,service}=setup(t)
  const a=await rpc('openDocument',{root:A,path:'x.md'})
  const documentId=a.documentId
  const {revision}=await rpc('edit',{documentId,revision:a.revision,text:'未写回'})
  resources.shift()
  assert.deepEqual((await rpc('roots')).roots,[B])
  assert.equal((await rpc('catalog')).root,B)
  await assert.rejects(rpc('catalog',{root:A}))
  await assert.rejects(rpc('openDocument',{root:A,path:'x.md'}))
  await assert.rejects(rpc('newDraft',{root:A}))
  await assert.rejects(rpc('save',{documentId,revision}))
  await assert.rejects(tool('open',{path:'x.md'}))
  await assert.rejects(rpc('openDocument',{path:'x.md'}))
  await assert.rejects(rpc('newDraft',{}))
  const b=await tool('open',{root:B,path:'x.md'})
  assert.equal(b.file_path,join(B,'x.md'))
  assert.equal(table.get(service.recordKey('s',b.document_id)).anchor,A)
  assert.equal((await rpc('directory')).recoveries[0].root,A)
  await service.dispose()
  const next=new Manuscripts(ctx,table)
  t.after(()=>next.dispose())
  const request=(action,extra)=>next.request({sessionId:'s',owner:'new',documentId,action,revision,...extra})
  const reads=control.stats.readBytes
  const recovered=await request('snapshot')
  assert.equal(recovered.state.workspaceId,A)
  assert.equal(recovered.state.text,'未写回')
  assert.equal(control.stats.readBytes,reads)
  await assert.rejects(request('duplicate',{root:A}))
  const copy=()=>request('duplicate',{root:B,id:'one'})
  const [left,right]=await Promise.all([copy(),copy()])
  assert.equal(left.copyId,right.copyId)
  assert.equal(control.files.get(join(B,'x-副本.md')).text,'未写回')
  assert.equal(table.get(next.recordKey('s',documentId)).draft,'未写回')
  assert.equal(control.files.get(join(A,'x.md')).text,'A')
  assert.equal(control.files.get(join(B,'x.md')).text,'B')
  assert.equal(control.stats.writes.length,1)
  resources.pop()
  assert.deepEqual((await request('roots')).roots,[])
  await assert.rejects(request('duplicate',{root:B}))
})

test('显式选择真实同名子文件可打开保存，工具和列表共用绑定，创建及另存不允许猜测',async t=>{
  const {A,B,ctx,control,rpc,tool}=setup(t)
  const path='B-extra/人物.md',file=join(A,path)
  control.put(file,'内')
  control.put(join(B,'人物.md'),'外')
  const list=ctx.fs.listDir
  ctx.fs.listDir=root=>root===A?[{type:'directory',name:'B-extra',target:join(A,'B-extra')}]:list(root)
  assert.deepEqual((await rpc('catalog',{root:A})).paths,[path])
  const a=await rpc('openDocument',{root:A,path})
  assert.equal((await tool('open',{root:A,path})).document_id,a.documentId)
  assert.equal(a.state.text,'内')
  const documentId=a.documentId
  const {revision}=await rpc('edit',{documentId,revision:a.revision,text:'新'})
  await rpc('save',{documentId,revision})
  assert.equal(control.files.get(file).text,'新')
  assert.equal(control.files.get(join(B,'人物.md')).text,'外')
  await assert.rejects(tool('open',{path}))
  await assert.rejects(tool('open',{root:A,path:'B-extra/缺.md'}))
  await assert.rejects(tool('create',{root:A,path:'B-extra/新.md'}))
  await assert.rejects(rpc('newDraft',{root:A,folder:'B-extra',name:'新'}))
  await assert.rejects(tool('copy',{document_id:documentId,root:A,path:'B-extra/副本.md'}))
  assert.equal(control.stats.writes.length,1)
})

test('首次保存回执丢失后又收到输入，重启确认旧写入仍保留后续草稿',async t=>{
  const {A,rpc,control,table,service,ctx}=setup(t)
  const {documentId}=await rpc('newDraft',{root:A})
  const record=service.recordKey('s',documentId)
  table.set(record,{...table.get(record),operation:'initial',pending:'定稿.md',draft:'后续输入',intentHash:hash('sha256','首次')})
  control.put(join(A,'定稿.md'),'首次')
  const next=new Manuscripts(ctx,table)
  t.after(()=>next.dispose())
  const {state}=await next.request({sessionId:'s',action:'snapshot',documentId})
  assert.equal(state.path,'定稿.md')
  assert.equal(state.text,'后续输入')
  assert.equal(state.dirty,true)
  assert.equal(state.review,true)
  assert.equal(control.stats.writes.length,0)
})

test('面板冲突时移除起始根，只剩 B 仍先确认来源和目标，取消无写入',async t=>{
  const ws=setup(t),{A,B,control,rpc,resources}=ws
  const path='第一章.txt'
  for(const root of [A,B])control.put(join(root,path),root===A?'甲':'乙')
  const {documentId}=await rpc('openDocument',{root:A,path})
  const host=panel(t,ws),view=host.mount(host.add(documentId))
  async function until(predicate){
    for(let i=0;i<300;i++){
      const found=view.render().find(predicate)
      if(found)return found
      await delay(6)
    }
    assert.fail(String(predicate)+' '+view.render().filter(n=>n.role==='alert').map(n=>n.text))
  }
  await until(n=>n.type==='textarea'&&n.value==='甲')
  view.type('待转存')
  control.put(join(A,path),'外改')
  t.mock.timers.tick(650)
  await until(n=>n.type==='button'&&n.text==='比较版本'&&!n.disabled)
  const attempts=control.stats.writes.length
  resources.shift()
  view.click('另存副本')
  const dialog=await until(n=>n.type==='dialog')
  assert.match(dialog.text,/来源文稿.*第一章.txt.*A/)
  assert.ok(dialog.text.includes(B))
  view.click('取消')
  assert.equal(view.body().value,'待转存')
  assert.equal(control.stats.writes.length,attempts)
  view.click('另存副本')
  await until(n=>n.type==='dialog')
  const confirm=view.render().filter(n=>n.type==='button'&&n.text==='另存副本').at(-1)
  assert.ok(!confirm.disabled)
  await confirm.onClick()
  await until(()=>control.files.get(join(B,'第一章-副本.txt'))?.text==='待转存')
  assert.equal(control.files.get(join(A,path)).text,'外改')
  assert.equal(control.files.get(join(B,path)).text,'乙')
  assert.equal(control.stats.writes.length,attempts+1)
})

test('覆盖已落盘但未收到回执，仅按原稿核对并清除待核对记录，不重写',async t=>{
  const {A,ctx,service,table,rpc,control}=setup(t)
  const a=await rpc('openDocument',{root:A,path:'x.md'})
  const documentId=a.documentId
  await rpc('edit',{documentId,revision:a.revision,text:'写入'})
  await service.persist(await service.load('s',documentId),'x.md')
  control.put(join(A,'x.md'),'写入')
  const next=new Manuscripts(ctx,table)
  t.after(()=>next.dispose())
  const {state}=await next.request({sessionId:'s',action:'snapshot',documentId})
  assert.equal(state.dirty,false)
  assert.equal(state.pendingPath,undefined)
  assert.equal(table.get(next.recordKey('s',documentId)).pending,undefined)
  assert.equal(control.stats.writes.length,0)
})

test('注册表存在但会话、环境或资源暂不可查时不回退起始根，缺省注册表才兼容单根',async t=>{
  const {A,B,ctx,resources,control,rpc}=setup(t)
  const {documentId,revision}=await rpc('openDocument',{root:A,path:'x.md'})
  const edit=await rpc('edit',{documentId,revision,text:'保留'})
  resources.shift()
  assert.deepEqual((await rpc('roots')).roots,[B])
  const registry=ctx.get('workspaceRegistry')
  const resolve=registry.resolveBySession
  const env=registry.environments.get('env')
  for(const missing of [
    ()=>{registry.resolveBySession=()=>undefined},
    ()=>{registry.resolveBySession=resolve;registry.environments.delete('env')},
    ()=>registry.environments.set('env',{}),
    ()=>{registry.resolveBySession=()=>{throw Error('offline')}}
  ]){
    missing()
    assert.deepEqual((await rpc('roots')).roots,[])
    await assert.rejects(rpc('catalog',{root:A}))
    await assert.rejects(rpc('save',{documentId,revision:edit.revision}))
    assert.equal((await rpc('snapshot',{documentId})).state.text,'保留')
  }
  assert.equal(control.stats.writes.length,0)
  registry.resolveBySession=resolve
  registry.environments.set('env',env)
  assert.deepEqual((await rpc('roots')).roots,[B])
  const get=ctx.get
  ctx.get=name=>name==='workspaceRegistry'?undefined:get(name)
  assert.deepEqual((await rpc('roots')).roots,[A])
  assert.equal((await rpc('catalog')).root,A)
})

async function waitForPanel(view,predicate){
  for(let i=0;i<300;i++){
    const node=view.render().find(predicate)
    if(node)return node
    await delay(5)
  }
  assert.fail(String(predicate))
}

test('重启冲突稿比较退出后目录回执中断，只重查目录，确认后才另存',async t=>{
  const ws=setup(t),{A,B,ctx,table,control,rpc}=ws
  control.put(join(A,'x.txt'),'A')
  control.put(join(B,'x.txt'),'B')
  const {documentId,revision}=await rpc('openDocument',{root:B,path:'x.txt'})
  await rpc('edit',{documentId,revision,text:'本地草稿'})
  await ws.service.dispose()
  control.put(join(B,'x.txt'),'外部版本')
  const service=new Manuscripts(ctx,table)
  t.after(()=>service.dispose())
  const host=panel(t,{service}),view=host.mount(host.add(documentId))
  await waitForPanel(view,n=>n.type==='button'&&n.text==='比较版本')
  view.click('比较版本')
  const compare=await waitForPanel(view,n=>n.type==='dialog'&&n.text.includes('外部版本'))
  compare.onClose()
  t.mock.timers.tick(400)
  host.dropReply=data=>data.action==='roots'
  await view.click('另存副本')
  assert.equal(host.calls.filter(c=>c.action==='roots').length,1)
  assert.equal(host.calls.some(c=>c.action==='duplicate'),false)
  assert.equal(view.body().value,'本地草稿')
  assert.match(view.find(n=>n.role==='alert'&&n.id!=='kw-error-s').text,/无法获取.*目录/)
  host.dropReply=null
  await view.click('重新获取目录')
  assert.equal(view.find(n=>n.type==='select').value,B)
  assert.equal(control.stats.writes.length,0)
  host.dropReply=data=>data.action==='duplicate'
  await view.render().filter(n=>n.type==='button'&&n.text==='另存副本').at(-1).onClick()
  assert.ok(view.render().some(n=>n.role==='alert'&&n.text==='保存结果待核对'))
  assert.equal(host.calls.filter(c=>c.action==='duplicate').length,1)
  assert.equal(control.files.get(join(A,'x.txt')).text,'A')
  assert.equal(control.files.get(join(B,'x.txt')).text,'外部版本')
  assert.equal(control.files.get(join(B,'x-副本.txt')).text,'本地草稿')
  assert.equal(control.stats.writes.length,1)
})

test('比较内另存重查到单目录仍需确认，文件复核断连不报保存未知',async t=>{
  const {host,view,resources,B,until,control}=await mountedB(t)
  view.type('待核对草稿')
  control.put(join(B,'第一章.txt'),'外部修改')
  t.mock.timers.tick(650)
  await until(n=>n.type==='button'&&n.text==='比较版本'&&!n.disabled)
  view.click('比较版本')
  await until(n=>n.type==='dialog'&&n.text.includes('外部修改'))
  resources.splice(0)
  await view.click('另存我的修改')
  assert.match(view.find(n=>n.type==='dialog').text,/没有可用的工作区目录/)
  resources.push({kind:'dir',path:B})
  const writes=control.stats.writes.length
  await view.click('重新获取目录')
  assert.ok(view.find(n=>n.type==='dialog').text.includes(B))
  assert.equal(host.calls.some(c=>c.action==='duplicate'),false)
  host.dropReply=data=>data.action==='disk'
  await view.render().filter(n=>n.type==='button'&&n.text==='另存副本').at(-1).onClick()
  assert.match(view.find(n=>n.type==='dialog').text,/无法读取文件/)
  view.click('取消')
  assert.equal(view.body().value,'待核对草稿')
  assert.equal(control.stats.writes.length,writes)
  assert.equal(host.calls.some(c=>c.action==='duplicate'),false)
})

test('目录查询期间重复点击只查一次，单目录也不能另存查询后变化的正文',async t=>{
  const {host,view,resources,B,control,until}=await mountedB(t)
  view.type('草稿一')
  control.put(join(B,'第一章.txt'),'外部修改')
  t.mock.timers.tick(650)
  await until(n=>n.type==='button'&&n.text==='比较版本'&&!n.disabled)
  resources.shift()
  const gate=Promise.withResolvers()
  host.beforeReply=data=>data.action==='roots'?gate.promise:undefined
  const copy=view.button('另存副本')
  const pending=copy.onClick()
  await copy.onClick()
  await until(()=>host.calls.some(c=>c.action==='roots'))
  view.type('草稿二')
  gate.resolve()
  await pending
  assert.equal(host.calls.filter(c=>c.action==='roots').length,1)
  assert.equal(host.calls.some(c=>c.action==='duplicate'||c.action==='rescue'),false)
  assert.ok(view.render().some(n=>n.role==='alert'&&n.text.includes('版本已变化')))
  assert.equal(view.body().value,'草稿二')
  assert.equal(control.files.get(join(B,'第一章.txt')).text,'外部修改')
})

test('多目录本地暂存沿用来源目录一键另存，丢回执不清候选也不重发',async t=>{
  const ws=setup(t),{A,B,control,rpc}=ws
  for(const dir of [A,B])control.put(join(dir,'原稿.txt'),'原件')
  const {documentId,state}=await rpc('openDocument',{root:B,path:'原稿.txt'})
  const host=panel(t,ws)
  const key='dsh-writing:v2:draft:'+encodeURIComponent(B)+':'+encodeURIComponent(state.filePath)+':writer'
  const raw=JSON.stringify({schema:2,sessionId:'s',windowId:'prior',version:'older',text:'本地暂存',updatedAt:1})
  host.storage.set(key,raw)
  const view=host.mount(host.add(documentId))
  await waitForPanel(view,n=>n.type==='button'&&n.text==='另存副本')
  host.dropReply=data=>data.action==='rescue'
  await view.click('另存副本')
  assert.deepEqual(host.calls.filter(c=>c.action==='rescue').map(c=>c.root),[B])
  assert.equal(host.storage.get(key),raw)
  assert.equal(view.body().value,'原件')
  assert.ok(view.render().some(n=>n.role==='alert'&&n.text==='保存结果待核对'))
  assert.equal(control.stats.writes.length,1)
  assert.equal(control.files.get(join(A,'原稿.txt')).text,'原件')
  assert.equal(control.files.get(join(B,'原稿.txt')).text,'原件')
  assert.equal([...control.files.values()].filter(f=>f.text==='本地暂存').length,1)
})

test('多目录新稿保存失败后另存当前稿沿用原根，另存回执中断仍可见',async t=>{
  const ws=setup(t),{B,service,control,rpc}=ws
  const {documentId,revision}=await rpc('newDraft',{root:B,extension:'.txt'})
  await rpc('edit',{documentId,revision,text:'待另存的新稿'})
  const book=await service.load('s',documentId)
  book.m.set({error:true,status:'原目录不可用'})
  const host=panel(t,ws),view=host.mount(host.add(documentId))
  await waitForPanel(view,n=>n.type==='button'&&n.text==='另存当前稿')
  host.dropReply=data=>data.action==='rescue'
  await view.click('另存当前稿')
  assert.deepEqual(host.calls.filter(c=>c.action==='rescue').map(c=>c.root),[B])
  assert.equal(view.body().value,'待另存的新稿')
  assert.equal(control.stats.writes.length,1)
  assert.ok(view.render().some(n=>n.role==='alert'&&n.text==='保存结果待核对'))
})
