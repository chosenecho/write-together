import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,statSync,writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {replica} from './replica.mjs'
import {Manuscripts} from './service.mjs'
import {fixture} from './tests/helpers/workspace.mjs'

const tick=()=>new Promise(resolve=>setImmediate(resolve))
function windowStub(){
  const storage=new Map()
  const localStorage={
    get length(){return storage.size},
    key:i=>[...storage.keys()][i],
    getItem:key=>storage.get(key)??null,
    setItem:(key,value)=>storage.set(key,value),
    removeItem:key=>storage.delete(key)
  }
  return {document:new EventTarget(),localStorage,sessionStorage:localStorage}
}

async function pair(){
  const {ctx,control}=fixture()
  const table=new Map()
  table.put=table.set
  const service=new Manuscripts(ctx,table)
  await service.execute('s',{action:'create',path:'a.md',text:'原文'})
  const received=[]
  const api={
    writingTogether:{
      request:async body=>{
        const data=JSON.parse(body)
        try{return {ok:true,value:JSON.stringify(await service.request(data))}}
        catch(e){return {ok:true,value:JSON.stringify({code:e.code,error:e.message})}}
      },
      watch:(body,signal)=>service.watch(JSON.parse(body),signal)
    },
    $stream({open}){
      const ac=new AbortController()
      return {
        async *[Symbol.asyncIterator](){
          for await(const snapshot of open(ac.signal)){
            received.push(snapshot)
            yield {value:JSON.stringify(snapshot),accept(){}}
          }
        },
        dispose(){ac.abort()}
      }
    }
  }
  const win=windowStub()
  const left=replica('s',Promise.resolve(api),win)
  const right=replica('s',Promise.resolve(api),windowStub())
  return {left,right,control,service,received,storage:win.localStorage}
}

test('只查看宿主草稿不产生本地候选，开始组词后只暂存本窗口输入',async()=>{
  const {left,right,storage}=await pair()
  const drafts=()=>Array.from({length:storage.length},(_,i)=>storage.key(i))
    .filter(k=>k.startsWith('dsh-writing:v2:draft:')).map(k=>JSON.parse(storage.getItem(k)).text)
  const stop=right.watch()
  let close=left.watch()
  await tick()
  right.manual('已由宿主接收')
  await tick()
  assert.equal(left.snapshot().dirty,true)
  close()
  assert.deepEqual(drafts(),[])
  close=left.watch()
  await tick()
  close()
  assert.deepEqual(drafts(),[])
  close=left.watch()
  await tick()
  left.set({composing:true})
  left.manual('本窗口组词')
  close()
  assert.deepEqual(drafts(),['本窗口组词'])
  stop()
})

test('两个订阅窗口同步，卸载后不消费消息，重连直接读取完整最新快照',async()=>{
  const {left,right,service,control,received}=await pair()
  const unsubscribe=left.watch()
  const stop=right.watch()
  await tick()
  assert.equal(received.length,2)
  left.manual('更新')
  await tick()
  assert.equal(right.snapshot().text,'更新')
  assert.equal(right.snapshot().dirty,true)
  assert.equal(control.files.get('/work/a.md').text,'原文')
  assert.equal(await left.save(),true)
  await tick()
  assert.equal(right.snapshot().dirty,false)
  stop()
  await tick()
  await service.execute('s',{action:'create',path:'b.md',text:'第二篇'})
  await tick()
  assert.equal(right.snapshot().path,'a.md')
  assert.equal(left.snapshot().path,'b.md')
  const again=right.watch()
  await tick()
  assert.equal(right.snapshot().text,'第二篇')
  unsubscribe()
  again()
  await tick()
  assert.equal((await service.load('s')).views.size,0)
  await service.dispose()
})

test('并发手改只接受一个依据版本，另一窗口保留原文和本地输入',async()=>{
  const {left,right,service,control}=await pair()
  await Promise.all([left.refresh(),right.refresh()])
  left.manual('甲')
  right.manual('乙')
  await tick()
  assert.equal([left,right].filter(m=>m.snapshot().nativeConflict).length,1)
  const rejected=left.snapshot().nativeConflict?left:right
  const accepted=rejected===left?right:left
  await accepted.save()
  await rejected.refresh()
  assert.equal(rejected.snapshot().dirty,true)
  assert.notEqual(rejected.snapshot().text,control.files.get('/work/a.md').text)
  await service.dispose()
})

test('在途保存只确认对应稿，保存完成前再次输入仍显示未保存',async()=>{
  const {left,service,control}=await pair()
  const stop=left.watch()
  await tick()
  left.manual('先写')
  await tick()
  const {fs}=service.ctx
  const write=fs.writeText
  let resume
  const gate=new Promise(resolve=>{resume=resolve})
  fs.writeText=async(...args)=>{await gate;return write(...args)}
  const first=left.save()
  await tick()
  left.manual('再写')
  resume()
  await first
  await tick()
  assert.equal(control.files.get('/work/a.md').text,'先写')
  assert.equal(left.snapshot().text,'再写')
  assert.equal(left.snapshot().dirty,true)
  assert.equal(await left.save(),true)
  assert.equal(control.files.get('/work/a.md').text,'再写')
  stop()
  await service.dispose()
})

test('空闲释放 200 个会话，保留订阅、组词、在途操作和未保存稿，重载核对磁盘',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {ctx}=fixture()
  ctx.workspaceFiles.scopeOf=id=>({sessionId:id,roots:[{host:{kind:'local'},rootDir:'/work'}]})
  const table=new Map()
  table.put=table.set
  const service=new Manuscripts(ctx,table)
  for(let i=0;i<200;i++)await service.execute('id'+i,{action:'create',path:i+'.txt',text:'正文'+i})
  const ac=new AbortController()
  const stream=service.watch({sessionId:'id0',owner:'viewer'},ac.signal)
  await stream.next()
  const b=await service.load('id1')
  await service.request({action:'pending',sessionId:b.sid,owner:'ime',revision:b.revision,value:true})
  const dirty=await service.load('id2')
  await service.request({action:'edit',sessionId:dirty.sid,owner:'writer',revision:dirty.revision,text:'未保存'})
  let release
  const gate=new Promise(resolve=>{release=resolve})
  table.put=async(k,v)=>{if(k==='id3')await gate;table.set(k,v)}
  const writing=service.execute('id3',{action:'save'})
  await tick()
  t.mock.timers.tick(61000)
  assert.deepEqual([...service.books.keys()],['id0','id1','id2','id3'])
  assert.equal(service.active.size,4)
  release()
  await writing
  ac.abort()
  await stream.return()
  await service.request({action:'pending',sessionId:b.sid,owner:'ime',revision:b.revision,value:false})
  await service.execute('id2',{action:'save'})
  t.mock.timers.tick(61000)
  assert.equal(service.active.size,0)
  assert.equal(service.books.size,0)
  assert.equal((await service.load('id2')).m.snapshot().text,'未保存')
  await service.dispose()
  assert.equal(service.books.size,0)
})

test('未决保存重启后仅查看再断线不重写，用户明确保存后才落盘',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {ctx,control}=fixture()
  const table=new Map()
  table.put=table.set
  const first=new Manuscripts(ctx,table)
  await first.execute('s',{action:'create',path:'a.md',text:'磁盘'})
  const {revision}=await first.load('s')
  await first.request({sessionId:'s',owner:'writer',action:'edit',revision,text:'待核对'})
  await first.persist(await first.load('s'),'a.md')
  await first.dispose()
  const service=new Manuscripts(ctx,table)
  const stream=service.watch({sessionId:'s',owner:'again'},new AbortController().signal)
  const frame=(await stream.next()).value
  assert.equal(frame.state.review,true)
  assert.match(frame.state.status,/待核对/)
  await stream.return()
  t.mock.timers.tick(62000)
  await tick()
  assert.equal(control.files.get('/work/a.md').text,'磁盘')
  assert.equal(table.get('s').pending,'a.md')
  await service.request({sessionId:'s',action:'save',revision:frame.revision})
  assert.equal(control.files.get('/work/a.md').text,'待核对')
  assert.equal(table.get('s').pending,undefined)
  await service.dispose()
})

test('首页点击文稿时订阅先到不能误报关闭，外部文件与冲突草稿同时保留',async()=>{
  const {left,service,control,storage}=await pair()
  control.put('/work/article.md','外部文件')
  const raw=JSON.stringify({schema:2,sessionId:'s',windowId:'other',updatedAt:100,text:'冲突输入',version:'v1'})
  storage.setItem('dsh-writing:v2:draft:%2Fwork:%2Fwork%2Farticle.md:other',raw)
  const stop=left.watch()
  await tick()
  assert.equal(await left.open('read','article.md'),true,left.snapshot().status)
  await left.refresh()
  const s=left.snapshot()
  assert.equal(s.text,'外部文件')
  assert.equal(s.recoveryConflict?.text,'冲突输入')
  assert.doesNotMatch(s.status,/关闭或切换/)
  assert.equal(control.files.get('/work/article.md').text,'外部文件')
  stop()
  await service.dispose()
})

test('空闲后释放正文，切回可重做，外部改稿后不还原过期历史',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {service,control}=await pair()
  const path='a.md'
  await service.execute('s',{action:'nativeBegin',path,id:'rewrite'})
  control.put('/work/a.md','第二稿')
  await service.execute('s',{action:'nativeEnd',path,id:'rewrite'})
  assert.equal((await service.execute('s',{action:'undo'})).success,true)
  t.mock.timers.tick(59999)
  assert.equal(service.cold.size,0)
  t.mock.timers.tick(1)
  await service.packing
  assert.equal(service.books.size,0)
  assert.equal(service.active.size,0)
  assert.equal(service.cold.size,1)
  const cached=service.cold.get('s')
  assert.ok(statSync(cached.file).size>0)
  assert.equal(cached.data,undefined)
  assert.equal((await service.execute('s',{action:'redo'})).success,true)
  assert.equal(existsSync(cached.file),false)
  assert.equal(control.files.get('/work/a.md').text,'第二稿')
  t.mock.timers.tick(61000)
  await service.packing
  control.put('/work/a.md','外部新稿')
  const stale=service.cold.get('s').file
  const {m}=await service.load('s')
  assert.equal(existsSync(stale),false)
  assert.equal(m.snapshot().canUndo,false)
  assert.equal(m.snapshot().text,'外部新稿')
  assert.equal(service.cold.size,0)
  await service.dispose()
})

test('历史写入失败保留内存并重试，缓存损坏仍可打开原稿',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {service,control}=await pair()
  t.after(()=>service.dispose())
  const path='a.md'
  await service.execute('s',{action:'nativeBegin',path,id:'edit'})
  control.put('/work/a.md','已保存')
  await service.execute('s',{action:'nativeEnd',path,id:'edit'})
  const dir=service.cacheDir
  service.cacheDir=fileURLToPath(import.meta.url)
  t.mock.timers.tick(60000)
  await service.packing
  assert.equal(service.cold.size,0)
  assert.ok((await service.books.get('s')).m.snapshot().canUndo)
  service.cacheDir=dir
  t.mock.timers.tick(60000)
  await service.packing
  const {file}=service.cold.get('s')
  writeFileSync(file,'broken')
  const {m}=await service.load('s')
  assert.equal(m.snapshot().text,'已保存')
  assert.equal(m.snapshot().canUndo,false)
  assert.equal(existsSync(file),false)
})

test('首帧订阅先到，初始磁盘核对完成前不把旧版本交给用户编辑',async t=>{
  const {service,left,control,received}=await pair()
  t.after(()=>service.dispose())
  const request=service.request.bind(service)
  const gate=Promise.withResolvers()
  service.request=async a=>{
    if(a.action==='snapshot')await gate.promise
    return request(a)
  }
  const ready=left.restore(),stop=left.watch()
  t.after(stop)
  await tick()
  assert.equal(received[0].state.text,'原文')
  assert.ok(!left.snapshot().path)
  control.put('/work/a.md','新版本')
  gate.resolve()
  await ready
  assert.equal(left.snapshot().text,'新版本')
  left.manual('首次输入')
  assert.equal(await left.save(),true)
  assert.equal(control.files.get('/work/a.md').text,'首次输入')
})

test('只读目录和磁盘查询中断与可能落盘的操作分别提示，未知操作保守处理',async()=>{
  const api={writingTogether:{request:async()=>({ok:false})}}
  const m=replica('s',Promise.resolve(api),windowStub())
  await assert.rejects(m.rpc('roots'),/目录/)
  await assert.rejects(m.rpc('disk'),/无法读取文件/)
  for(const action of ['resolve','hide','save','duplicate','rescue','futureAction'])
    await assert.rejects(m.rpc(action),/保存结果待核对/)
})
