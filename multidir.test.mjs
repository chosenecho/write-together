import test from 'node:test'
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
  copy.onChange({target:{value:A}})
  await view.click('另存副本')
  assert.equal(control.files.get(join(A,'note-副本.txt')).text,'revised')
  assert.equal(control.files.get(join(B,'note.txt')).text,'revised')
})
