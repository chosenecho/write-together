import test from 'node:test'
import assert from 'node:assert/strict'
import {createWorkspace,createText,nativeWrite} from './tests/helpers/client-harness.mjs'
const idle=()=>new Promise(resolve=>setImmediate(resolve))
async function setup(t,text='原稿'){
  t.mock.timers.enable({apis:['setTimeout']})
  const {control,createEditor}=createWorkspace()
  const m=createEditor('s')
  assert.ok((await m.run(createText(text))).success)
  return {m,control,createEditor,path:m.snapshot().path,tick:async ms=>{t.mock.timers.tick(ms);await idle()}}
}

for(const choice of ['恢复','另存','丢弃'])test('W-C 冲突暂停、继续输入并'+choice,async t=>{
  const {m,control,path,tick}=await setup(t)
  m.manual('初稿')
  control.put(path,'外部')
  assert.equal(await m.save(),false)
  assert.ok(m.snapshot().nativeConflict)
  m.manual('最新')
  await tick(750)
  assert.equal(control.calls.filter(c=>c.action==='save').length,1)
  assert.equal(control.disk(path),'外部')
  assert.equal(control.drafts()[0].text,'最新')
  assert.equal((await m.run({action:'nativeBegin',path,id:'1'})).success,false)
  if(choice==='恢复'){
    assert.ok(await m.recoverStash(false))
    assert.ok(m.snapshot().dirty)
    assert.equal(m.snapshot().text,'最新')
    await tick(750)
    assert.equal(control.disk(path),'外部')
    assert.ok(await m.save())
    assert.equal(control.disk(path),'最新')
  }else{
    if(choice==='丢弃'){
      await m.discardStash()
      assert.equal(m.snapshot().text,'外部')
    }else{
      assert.ok(await m.recoverStash(true))
      assert.notEqual(m.snapshot().path,path)
      assert.equal(control.disk(m.snapshot().path),'最新')
    }
    assert.equal(control.disk(path),'外部')
  }
  assert.equal(control.drafts().length,0)
})

test('W-D 保存失败持续到保存成功，失败引用与输入不清除原因',async t=>{
  const {m,control}=await setup(t)
  m.manual('正文')
  control.failSaves=()=> '没有写权限'
  assert.equal(await m.save(),false)
  m.quote({selectionStart:0,selectionEnd:2},{insertQuote:()=>false})
  assert.ok(m.snapshot().error)
  assert.match(m.snapshot().status,/没有写权限/)
  m.manual('正文更新')
  assert.match(m.snapshot().status,/没有写权限/)
  control.failSaves=null
  assert.ok(await m.save())
  assert.equal(m.snapshot().error,false)
})

for(const middle of [', middle, ','\n完整段落\n'])test('W-E 单次多处改写的撤销和重做 '+JSON.stringify(middle),async t=>{
  const original='A'+middle+'B'
  const {m,control,path}=await setup(t,original)
  const ai=original.replace('A',middle.startsWith('\n')?'开头\n新增':'开头').replace('B','结尾')
  await nativeWrite(m,control,ai,'1')
  const hand=s=>s.replace(middle,middle.slice(0,2)+'手改'+middle.slice(2))
  m.manual(hand(ai))
  for(const [action,want] of [['undo',hand(original)],['redo',hand(ai)]]){
    const result=await m.run({action})
    assert.ok(result.success,result.error)
    assert.equal(control.disk(path),want)
  }
})

test('同会话两个窗口各自清理本窗口草稿，停笔重新计时',async t=>{
  const {m,control,createEditor,path,tick}=await setup(t)
  const other=createEditor('s',{sessionStorage:new Map()})
  await other.open('read',path)
  other.manual('另一个窗口')
  other.set({composing:true})
  m.manual('修改')
  await tick(599)
  m.manual('修改2')
  await tick(599)
  assert.equal(control.disk(path),'原稿')
  const draft=control.drafts().find(d=>d.text==='另一个窗口')
  assert.ok(draft)
  await tick(1)
  assert.equal(control.disk(path),'修改2')
  assert.equal(control.calls.filter(c=>c.action==='save').length,1)
  assert.deepEqual(control.drafts(),[draft])
})

test('选择取消、空白选文、切换模式与临时高亮',async t=>{
  const {m,tick}=await setup(t,'正文   内容')
  m.select(0,2)
  m.select(0,0)
  assert.equal((await m.run({action:'state'})).target,undefined)
  m.select(2,5)
  assert.ok(!m.snapshot().selected)
  m.select(0,2)
  const result=await m.run({action:'reveal',mode:'source'})
  assert.ok(result.success)
  assert.equal((await m.run({action:'state'})).mode,'source')
  assert.ok(m.snapshot().mark)
  await tick(3500)
  assert.ok(!m.snapshot().mark)
  assert.ok(m.snapshot().selected)
})

test('W08 等待委托时正常自动保存，开始创建副本时冻结磁盘原稿',async t=>{
  const {m,control,path,tick}=await setup(t)
  m.manual('已同步')
  await tick(610)
  assert.equal(control.disk(path),'已同步')
  m.manual('新内容')
  const gate=Promise.withResolvers()
  control.createGate=gate.promise
  const copying=m.run({action:'copy',path:'副本.md'})
  await tick(0)
  control.put(path,'外部')
  await tick(600)
  gate.resolve()
  assert.equal((await copying).success,true)
  assert.equal(control.calls.filter(c=>c.action==='save').length,1)
  assert.equal(control.disk('副本.md'),'新内容')
  assert.equal(control.disk(path),'外部')
  assert.equal(m.snapshot().version,control.version('副本.md'))
})

test('W08 关闭等待在途写回，复用已保存版本，不重复提交',async t=>{
  const {m,control,path,tick}=await setup(t)
  const gate=Promise.withResolvers()
  control.saveGate=gate.promise
  m.manual('最新')
  await tick(600)
  let reopened=false
  const closing=m.close(()=>{reopened=true})
  gate.resolve()
  await closing
  assert.equal(control.calls.filter(c=>c.action==='save').length,1)
  assert.equal(control.disk(path),'最新')
  assert.equal(m.snapshot().version,control.version(path))
  assert.equal(m.snapshot().dirty,false)
  assert.equal(reopened,false)
})

test('Markdown 定位滚动请求不能代替实际可见性',async()=>{
  const md=await import('./markdown/editor.mjs')
  let top=250,scrolls=0
  const view={coordsAtPos:pos=>pos===8?{top,bottom:top+16}:null,
    scrollDOM:{getBoundingClientRect:()=>({top:20,bottom:120})},dispatch(){scrolls++}}
  assert.equal(md.revealPosition(view,8),false)
  assert.equal(scrolls,1)
  top=60
  assert.equal(md.revealPosition(view,8),true)
  assert.equal(md.revealPosition(view,50),false)
})

test('切换模式及高亮消退均不清除当前有效选区',async t=>{
  const {m,tick}=await setup(t,'测试')
  m.select(0,2)
  for(const mode of ['source','formatted']){
    assert.ok((await m.run({action:'reveal',mode})).success)
    assert.equal((await m.run({action:'state'})).mode,mode)
    assert.ok(m.snapshot().mark)
    await tick(3500)
    assert.ok(!m.snapshot().mark)
    assert.ok(m.snapshot().selected)
  }
})

test('仅切换模式不要求已有定位，空白选区没有引用浮钮',async t=>{
  const {m}=await setup(t,'正文   内容')
  m.select(2,5)
  assert.ok(!m.snapshot().selected)
  assert.ok((await m.run({action:'reveal',mode:'source'})).success)
  assert.equal(m.snapshot().source,true)
})

test('对话切稿必须使排队的旧请求过期',async t=>{
  const {m}=await setup(t)
  const expected=m.epoch()
  await m.run({action:'create',path:'b.md',text:'新稿'})
  assert.equal((await m.run({action:'reveal',paragraph:1},undefined,expected)).success,false)
})

test('同一行保留独立选区，手改真的重叠时禁止部分撤销',async t=>{
  const {m,control,path}=await setup(t,'开始，🌙月亮，结束')
  m.select(5,7)
  await nativeWrite(m,control,'新开始！🌙月亮！新结束','turn')
  assert.deepEqual(m.snapshot().selected,{start:6,end:8})
  m.manual('改开始！🌙月亮！新结束')
  assert.equal((await m.run({action:'undo'})).success,false)
  assert.equal(control.disk(path),'新开始！🌙月亮！新结束')
})

test('另存保留原稿换行和 BOM',async t=>{
  const {m,control}=await setup(t,'\uFEFF首行\r\n末行')
  m.manual('首行\n更新')
  assert.ok((await m.run({action:'copy',path:'copy.md'})).success)
  assert.equal(control.disk('copy.md'),'\uFEFF首行\r\n更新')
})

test('预览同一文稿应保留尚未保存的输入，切稿保存失败不得切走',async t=>{
  const {m,path,control}=await setup(t)
  m.manual('输入')
  control.failSaves=()=> '保存失败'
  assert.ok((await m.run({action:'open',path})).success)
  assert.equal(m.snapshot().text,'输入')
  control.put('b.md','B')
  assert.equal((await m.run({action:'open',path:'b.md'})).success,false)
  assert.equal(m.snapshot().path,path)
  assert.equal(m.snapshot().text,'输入')
})

test('展开失败区分已写入与未确认，原稿已切换时拒绝重试打开',async t=>{
  const {m,path}=await setup(t)
  const failed=await m.run({action:'open',path},()=>{throw Error('展开失败')})
  assert.equal(failed.displayFailed,true)
  await m.open('create','其他.md','另稿')
  m.manual('手改')
  assert.equal((await m.run({action:'open',path,reopenOnly:true})).success,false)
  assert.equal(m.snapshot().path,'其他.md')
  assert.ok(m.snapshot().dirty)
})

test('保存失败和另存重名同时发生应保留两项原因和原始输入',async t=>{
  const {m,path,control,tick}=await setup(t)
  m.manual('修改')
  control.put('已有.md','已有')
  const gate=Promise.withResolvers()
  control.createGate=gate.promise
  control.failSaves=()=> '磁盘已满'
  await tick(600)
  assert.match(m.snapshot().status,/磁盘已满/)
  const copy=m.run({action:'copy',path:'已有.md'})
  await idle()
  await tick(600)
  gate.resolve()
  assert.equal((await copy).success,false)
  assert.match(m.snapshot().status,/磁盘已满/)
  assert.match(m.snapshot().status,/已存在/)
  assert.equal(control.disk(path),'原稿')
  assert.equal(control.disk('已有.md'),'已有')
  assert.equal(control.drafts()[0].text,'修改')
})

test('冲突后用户未处理前，切换失败不覆盖错误原因，引用失败仍给出额外说明',async t=>{
  const {m,path,control}=await setup(t)
  m.manual('修改')
  control.put(path,'外部')
  await m.save()
  m.quote({selectionStart:0,selectionEnd:1},{insertQuote:()=>false})
  assert.match(m.snapshot().quoteError,/引用/)
  assert.match(m.snapshot().status,/版本/)
  m.manual('更新')
  assert.equal(m.snapshot().quoteError,null)
  assert.match(m.snapshot().status,/版本/)
})

test('另一窗口自动恢复后形成独立草稿，保存不清理原窗口',async t=>{
  const {m,path,control,createEditor}=await setup(t)
  m.manual('原窗口')
  m.flushStash()
  const [original]=control.drafts()
  const second=createEditor('s',{sessionStorage:new Map()})
  await second.open('read',path)
  assert.equal(second.snapshot().text,'原窗口')
  second.manual('新窗口')
  second.flushStash()
  assert.equal(control.drafts().length,2)
  await second.save()
  assert.deepEqual(control.drafts(),[original])
  assert.equal(control.disk(path),'新窗口')
})

test('切换稿件后显示失败只上报本次成功创建的文件',async t=>{
  const {m,control}=await setup(t)
  const gate=Promise.withResolvers()
  control.createGate=gate.promise
  const pending=m.run({action:'create',path:'created.md',text:'新稿'},()=>assert.fail('不得抢回'))
  await idle()
  await m.close()
  gate.resolve()
  const result=await pending
  assert.equal(result.success,false)
  assert.equal(control.disk('created.md'),'新稿')
  assert.equal(result.path,'created.md')
  assert.ok(result.saved)
  assert.notEqual(m.snapshot().path,'created.md')
})

test('版本冲突的路由错误需携带明确代码',async t=>{
  const {m,control,path}=await setup(t)
  control.put(path,'外部')
  await assert.rejects(m.call('save',{path,text:'旧稿',version:'old'}),{code:'FS_STALE_VERSION'})
})

test('撤销历史不跨过过期文件版本，手改期间相同错误仍保留草稿',async t=>{
  const {m,control,path,tick}=await setup(t)
  await nativeWrite(m,control,'初次改稿')
  m.manual('继续编辑')
  control.put(path,'新版本')
  await tick(600)
  assert.equal(m.snapshot().canUndo,false)
  assert.equal(m.snapshot().canRedo,false)
  assert.equal(control.drafts()[0].text,'继续编辑')
})

test('W-E 长行两端修改后保留中间的独立手改',async t=>{
  const middle='一'.repeat(35000)+'尾标记'+'二'.repeat(35000)
  const {m,control,path}=await setup(t,'A'+middle+'B')
  await nativeWrite(m,control,'XX'+middle+'Y','1')
  m.manual('XX'+middle.replace('尾标记','尾手改标记')+'Y')
  assert.ok((await m.run({action:'undo'})).success)
  assert.equal(control.disk(path),'A'+middle.replace('尾标记','尾手改标记')+'B')
})

test('排版下空替代文字图片隐藏来源，代码示例与源码保持字面量',async()=>{
  const md=await import('./markdown/editor.mjs')
  const {visibleText}=await import('./markdown/layout.mjs')
  const raw='![](https://example.org/a) 和 `![](demo)`'
  for(const source of [false,true]){
    const {parsed}=md.format(raw,source)
    assert.equal(visibleText(raw,0,raw.length,parsed),source?raw:' 和 ![](demo)')
  }
})

test('刷新时同一文稿的绝对路径和工作区相对路径能找到同一草稿',async t=>{
  const {m,control,path,createEditor}=await setup(t)
  const absolute='/demo/'+path
  m.set({filePath:absolute})
  m.manual('本地草稿')
  m.flushStash()
  control.files.set(absolute,control.files.get(path))
  const next=createEditor('s')
  assert.ok(await next.open('read',absolute))
  assert.equal(next.snapshot().text,'本地草稿')
  assert.ok(next.snapshot().dirty)
})

test('拒绝引用选区后仍保留保存失败，抛异常的引用接口也不能丢稿',async t=>{
  const {m,control}=await setup(t)
  control.failSaves=()=> '磁盘满'
  m.manual('新输入')
  await m.save()
  m.quote({selectionStart:0,selectionEnd:2},{insertQuote(){throw Error('引用异常')}})
  assert.match(m.snapshot().quoteError,/引用/)
  assert.equal(m.snapshot().status,'磁盘满')
  assert.ok(m.snapshot().dirty)
})
