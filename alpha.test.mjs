import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fixture} from './tests/helpers/workspace.mjs'
import {renameFile} from './files.mjs'
import {nativeBridge} from './native.mjs'
import {connect} from './replica.mjs'
import {Manuscripts} from './service.mjs'

const local=rootDir=>({host:{kind:'local'},rootDir})
const scope=(...roots)=>({sessionId:'s',roots})
const work=local('/work')
const remote={host:{kind:'exec-host',id:'server'},rootDir:'/work'}

test('alpha.2 与 RC.1 宿主兼容，开发与编辑器依赖锁定 RC.1，挂载后等待冒号服务键',async()=>{
  const json=name=>JSON.parse(readFileSync(new URL(name,import.meta.url)))
  const pkg=json('./package.json'),version='0.4.0-rc.1',hosts='0.4.0-alpha.2 || 0.4.0-rc.1'
  assert.equal(pkg.engines.dsh,hosts)
  for(const name of ['home-paths','tools','typert-protocol','storage-domain'])
    assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-'+name],hosts)
  assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'],'~4.2.2-alpha.4 || ~4.3.0')
  assert.equal(pkg.devDependencies['@deepseek-ai/dsh-tools'],version)
  assert.equal(json('./markdown/package.json').dependencies['@deepseek-ai/dsh-typert-protocol'],version)
  const lock=json('./markdown/package-lock.json').packages
  assert.equal(lock['node_modules/@deepseek-ai/dsh-typert-protocol'].version,version)
  for(const [key,value] of Object.entries(lock))if(key.startsWith('node_modules/@deepseek-ai/dsh-'))assert.equal(value.version,version)
  const api={$mount:async()=>()=>{}}
  let keys
  assert.equal(await connect({remote:api,effect(){},inject(k,fn){keys=k;fn({remote:api})}},{}),api)
  assert.deepEqual(keys,['remote:writingTogether'])
})

test('远程、混合、多根、跨会话或无效根不能经旧字段触发本机访问及原生同步',async()=>{
  const {ctx,control,call}=fixture()
  let resolves=0,dispatch=0
  ctx.fs.resolve=()=>{resolves++;throw Error('unexpected resolve')}
  const bridge=nativeBridge(ctx,()=>{dispatch++},new Map([['s',{path:'a.md'}]]))
  for(const invalid of [scope(),scope(remote),scope(work,remote),scope(work,local('/b')),
    scope(local('relative')),scope(local('')),scope(local('C:relative')),scope(null),
    scope({rootDir:'/work'}),{...scope(work),sessionId:'other'},{}]){
    ctx.workspaceFiles.scopeOf=()=>({...invalid,workspaceRoot:'/work'})
    for(const action of ['catalog','list','read','save','create'])
      await assert.rejects(call({action,text:'x',version:'1'}),/scope/)
    await assert.rejects(bridge({agent:{session:{id:'s'}},name:'edit',arguments:{file_path:'a.md'}},()=>{dispatch++}),/scope/)
  }
  assert.deepEqual([resolves,dispatch,control.stats.writes.length],[0,0,0])
})

test('旧会话草稿只在原本机根恢复，换根不能保存、复制或访问历史',async t=>{
  const {ctx,control}=fixture()
  const version=control.put('/work/a.md','disk')
  control.put('/other/a.md','other')
  const table=new Map([['s',{root:'/work',path:'a.md',version,draft:'draft',revision:'r',hidden:false}]])
  table.put=async(k,v)=>table.set(k,v)
  const service=new Manuscripts(ctx,table)
  t.after(()=>service.dispose())
  const rpc=action=>service.request({sessionId:'s',owner:'tab',action,revision:'r'})
  ctx.workspaceFiles.scopeOf=()=>({...scope(work),workspaceRoot:'/other'})
  const book=await service.load('s')
  assert.equal(book.m.snapshot().text,'draft')
  assert.equal(book.m.snapshot().filePath,'/work/a.md')
  ctx.workspaceFiles.scopeOf=()=>scope(local('/other'))
  for(const action of ['save','duplicate','snapshot'])await assert.rejects(rpc(action),/工作区/)
  assert.deepEqual(await rpc('changes'),{changes:[]})
  assert.deepEqual(await rpc('directory'),{documents:[]})
  assert.equal(table.get('s').draft,'draft')
  assert.equal(control.stats.writes.length,0)
})

test('写前换根拒绝落盘，改名回读期间换根保留源文件',async()=>{
  const {ctx,control,call}=fixture()
  let root=work
  ctx.workspaceFiles.scopeOf=()=>scope(root)
  const stat=ctx.fs.stat
  ctx.fs.stat=path=>{root=local('/other');return stat(path)}
  await assert.rejects(call({action:'create',text:'new'}),/scope/)
  assert.equal(control.stats.writes.length,0)
  root=work
  ctx.fs.stat=stat
  const version=control.put('/work/a.md','source')
  control.onRead=path=>{if(path==='/work/b.md')root=local('/other')}
  let deletes=0
  ctx.fs.deleteFile=async()=>{deletes++}
  await assert.rejects(renameFile(ctx,'s','a.md','b.md',version),/scope/)
  assert.equal(deletes,0)
  assert.deepEqual(control.stats.writes.map(w=>w.path),['/work/b.md'])
  assert.equal(control.files.get('/work/a.md').text,'source')
})

test('原生读取等待编辑器时换根或路径改指另一稿，释放同步且不派发',async()=>{
  for(const change of ['scope','alias']){
    const {ctx}=fixture()
    const resolve=ctx.fs.resolve
    let root=work,alias='/work/a.md',dispatch=0
    ctx.workspaceFiles.scopeOf=()=>scope(root)
    ctx.fs.resolve=(path,options)=>path==='link.md'?alias:resolve(path,options)
    const events=[]
    const bridge=nativeBridge(ctx,async(_,args)=>{
      events.push(args.action)
      if(change==='scope')root=remote
      else alias='/work/b.md'
      return {success:true}
    },new Map([['s',{path:'a.md'}]]))
    await assert.rejects(bridge({agent:{session:{id:'s'}},name:'read',arguments:{file_path:'link.md'}},
      ()=>{dispatch++}),change==='scope'?/scope/:/目标已变化/)
    assert.equal(dispatch,0)
    assert.deepEqual(events,['nativeBegin','nativeEnd'])
  }
})

test('嵌套根按真实目标保存与复制，旧根下同名稿保持原样',async t=>{
  const {ctx,control}=fixture()
  ctx.workspaceFiles.scopeOf=()=>({...scope(local('/work/nested')),workspaceRoot:'/work'})
  control.put('/work/A/a.md','outer')
  control.put('/work/nested/A/a.md','inside')
  const table=new Map()
  table.put=table.set
  const service=new Manuscripts(ctx,table)
  t.after(()=>service.dispose())
  const rpc=(action,args)=>service.request({sessionId:'s',owner:'tab',action,id:crypto.randomUUID(),...args})
  const {documentId,revision,state}=await rpc('openDocument',{path:'A/a.md'})
  assert.equal(state.workspaceId,'/work/nested')
  assert.equal(state.filePath,'/work/nested/A/a.md')
  const edit=await rpc('edit',{documentId,revision,text:'saved'})
  const saved=await rpc('save',{documentId,revision:edit.revision})
  const copy=await rpc('duplicate',{documentId,revision:saved.revision,name:'copy'})
  assert.notEqual(copy.copyId,documentId)
  assert.equal((await service.load('s',copy.copyId)).m.snapshot().filePath,'/work/nested/A/copy.md')
  assert.deepEqual(control.stats.writes.map(w=>[w.path,w.text]),[['/work/nested/A/a.md','saved'],['/work/nested/A/copy.md','saved']])
  assert.equal(control.files.get('/work/A/a.md').text,'outer')
})
