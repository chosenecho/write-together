import test from 'node:test'
import assert from 'node:assert/strict'
import {workspace,panel,drain} from './tests/product/panel.mjs'

const A='A/story.txt',B='B/story.txt'
const key=(key,extra={})=>({key,nativeEvent:{},preventDefault(){},stopPropagation(){},...extra})
const status=view=>view.find(n=>n.id==='kw-error-s').text
const options=view=>view.render().filter(n=>n.role==='option')
async function mount(host,id){
  const view=host.mount(host.add(id))
  view.render()
  await drain()
  view.render()
  return view
}

test('WP01 同名选稿按目录与活动行打开，首字符和手改撤销只作用于所选稿',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  ws.put('/work/'+A,'甲')
  ws.put('/work/'+B,'乙')
  const view=await mount(host)
  const search=()=>view.find(n=>n['aria-label']==='搜索文稿')
  search().onChange({target:{value:'甲'}})
  assert.deepEqual(options(view),[])
  search().onChange({target:{value:'story'}})
  assert.deepEqual(options(view).map(n=>n.title),[A,B])
  search().onKeyDown(key('ArrowDown',{currentTarget:search().ref.current}))
  const selected=options(view).find(n=>n['aria-selected'])
  assert.equal(selected.title,B)
  assert.equal(search()['aria-activedescendant'],selected.id)
  search().onKeyDown(key('Enter',{nativeEvent:{isComposing:true}}))
  assert.ok(!host.calls.some(c=>c.action==='openDocument'))
  search().onKeyDown(key('Enter'))
  await drain()
  view.render()
  await drain()
  assert.equal(view.body().value,'乙')
  view.type('首乙')
  assert.equal(status(view),'未保存')
  const undo=shiftKey=>view.body().onKeyDown(key('z',{ctrlKey:true,shiftKey,currentTarget:view.body().ref.current}))
  undo(false)
  assert.equal(view.body().value,'乙')
  undo(true)
  assert.equal(view.body().value,'首乙')
  await drain()
  t.mock.timers.tick(599)
  await drain()
  assert.equal(ws.stats.writes.length,0)
  t.mock.timers.tick(1)
  await drain()
  assert.equal(status(view),'已保存')
  assert.equal(ws.read(A),'甲')
  assert.equal(ws.read(B),'首乙')
  assert.deepEqual(ws.stats.writes.map(w=>w.path),['/work/'+B])
  assert.ok(!host.calls.some(c=>['undo','redo'].includes(c.action)))
})

test('WP02 同名双稿交错保存，迟到回执与重放不抢标签、不确认更新输入',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  ws.put('/work/'+A,'甲')
  ws.put('/work/'+B,'乙')
  const a=await ws.rpc('openDocument',{path:A}),b=await ws.rpc('openDocument',{path:B})
  const left=await mount(host,a.documentId)
  const right=await mount(host,b.documentId)
  host.activate(left.tab)
  const disk=Promise.withResolvers()
  t.after(disk.resolve)
  const write=ws.fs.writeText
  ws.fs.writeText=async(...args)=>{
    if(args[0]==='/work/'+A)await disk.promise
    return write(...args)
  }
  const gate=Promise.withResolvers()
  t.after(gate.resolve)
  let delayed
  host.beforeReply=(data,result)=>{
    if(data.action==='save'&&data.documentId===a.documentId&&!delayed){
      delayed={data,result}
      return gate.promise
    }
  }
  left.type('甲一')
  left.click('保存')
  await drain()
  assert.equal(status(left),'保存中…')
  assert.equal(ws.read(A),'甲')
  left.type('甲二')
  host.activate(right.tab)
  right.type('乙一')
  right.click('保存')
  await drain()
  assert.equal(ws.read(B),'乙一')
  assert.equal(status(right),'已保存')
  right.type('乙二')
  right.select(1,2)
  disk.resolve()
  await drain()
  assert.ok(delayed?.result.success)
  assert.equal(ws.read(A),'甲一')
  gate.resolve()
  await drain()
  assert.equal(status(left),'未保存')
  assert.equal(status(right),'未保存')
  assert.equal(left.title().text,'● '+A)
  assert.equal(right.title().text,'● '+B)
  assert.ok(right.title()['aria-label'].includes('未保存'))
  assert.equal(left.body().value,'甲二')
  assert.equal(right.body().value,'乙二')
  assert.equal(host.active,right.tab)
  assert.ok(!right.button('引用').disabled)
  const replay=await ws.service.request(delayed.data)
  assert.equal(replay.revision,delayed.result.revision)
  assert.equal(replay.state.text,'甲一')
  for(const [doc,text] of [[a,'甲二'],[b,'乙二']]){
    const {state}=await ws.rpc('snapshot',{documentId:doc.documentId})
    assert.equal(state.text,text)
    assert.equal(state.dirty,true)
  }
  assert.deepEqual([ws.read(A),ws.read(B)],['甲一','乙一'])
  t.mock.timers.tick(600)
  await drain()
  assert.deepEqual([ws.read(A),ws.read(B)],['甲二','乙二'])
  assert.equal(ws.stats.writes.length,4)
  assert.deepEqual([status(left),status(right)],['已保存','已保存'])
})

test('WP03 同名同句选第二处，复制、跨稿引用和中英切换保留来源与完整选文',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  assert.equal(host.slots.has('conversation.composer.dock'),false)
  assert.ok(host.slots.has('conversation.input.left'))
  assert.equal(host.slots.has('conversation.chat.turnTail'),false)
  const sentence='雨落在窗前，屋檐下的人仍然等着那一班车。🌧️'
  const text=sentence+'\n'+sentence
  const start=sentence.length+1
  const docs=[]
  for(const path of [A,B]){
    ws.put('/work/'+path,text)
    docs.push(await ws.rpc('openDocument',{path}))
  }
  const left=await mount(host,docs[0].documentId),right=await mount(host,docs[1].documentId)
  left.select(start,text.length)
  await left.click('复制')
  assert.deepEqual(host.clipboard,[sentence])
  assert.equal(host.quotes.length,0)
  left.click('引用')
  right.select(start,text.length)
  host.language('en')
  assert.equal(right.body()['aria-label'],'Manuscript text')
  assert.equal(right.body().value,text)
  assert.equal(right.title().text,B)
  assert.equal(right.find(n=>n.type==='span'&&n.text.endsWith(' characters')).text,
    Array.from(text.replace(/\s/g,'')).length+' characters')
  assert.equal(status(right),'Saved')
  assert.equal(right.find(n=>n.role==='toolbar')['aria-label'],'Manuscript actions')
  right.click('More')
  assert.deepEqual(right.render().filter(n=>n.role==='menuitem').map(n=>n.text),
    ['New manuscript','Open manuscript','Rename','Save a copy'])
  right.click('More')
  right.click('Quote')
  await drain()
  assert.equal(host.quotes.length,2)
  for(const [i,{text:message,summary}] of host.quotes.entries()){
    const {documentId,revision,state}=docs[i]
    assert.ok(message.includes(state.path)&&message.includes(sentence))
    assert.ok(message.endsWith('['+(i?'Writing quote':'写作引用')+' '+documentId+' '+revision+' '+start+'-'+text.length+']'))
    assert.equal(summary.detail,sentence)
    assert.equal(summary.label,state.path+' · '+Array.from(sentence).slice(0,16).join('')+'…')
    assert.equal(ws.read(state.path),text)
  }
  assert.deepEqual(host.calls.filter(c=>c.action==='quotation').map(c=>[c.documentId,c.start,c.end]),
    docs.map(d=>[d.documentId,start,text.length]))
  host.language('zh')
  assert.equal(right.body()['aria-label'],'写作正文')
  assert.equal(status(right),'已保存')
  assert.equal(ws.stats.writes.length,0)
  assert.ok(!host.calls.some(c=>['edit','save','submitted'].includes(c.action)))
  // Feed the actual two quote envelopes back through the host message boundary.
  for(const request of ['比较这两段','修改这段','参考 A/story.txt，修改 B/story.txt 的结尾']){
    const rpcId=crypto.randomUUID()
    await ws.rpc('submitted',{rpcId,targetId:docs[0].documentId})
    ws.service.turn('s',true)
    const quoted=host.quotes.map(q=>q.text.split('\n').map(line=>'> '+line).join('\n')).join('\n')
    ws.service.message('s',{source:{rpcId},content:[{text:quoted+'\n'+request}]})
    const state=await ws.service.route('s',{action:'state'},{tool:true})
    assert.equal(state.active_document_id,docs[0].documentId)
    assert.deepEqual(state.references,docs.map(({documentId:id,revision})=>({id,revision,start,end:text.length})))
    await ws.service.guard('s',['/work/'+A,'/work/'+B])
    ws.service.turn('s',false)
  }
  assert.equal(ws.stats.writes.length,0)
})

test('WP04 组词中切换语言不提交中间字，结束时只保存最终输入并保留原格式',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  ws.put('/work/'+A,'\uFEFF甲\r\n乙')
  const {documentId}=await ws.rpc('openDocument',{path:A})
  const view=await mount(host,documentId)
  view.body().onCompositionStart()
  view.type('甲\n乙yu')
  view.select(0,1)
  assert.equal(view.button('引用').disabled,true)
  host.language('en')
  assert.equal(view.button('Save').disabled,true)
  assert.equal(view.body().value,'甲\n乙yu')
  assert.equal(status(view),'Unsaved')
  t.mock.timers.tick(1000)
  await drain()
  assert.ok(!host.calls.some(c=>['save','edit','quotation'].includes(c.action)))
  assert.equal(ws.read(A),'\uFEFF甲\r\n乙')
  view.type('甲\n乙雨')
  view.body().onCompositionEnd()
  await drain()
  t.mock.timers.tick(1000)
  await drain()
  assert.deepEqual(host.calls.filter(c=>c.action==='edit').map(c=>c.text),['甲\n乙雨'])
  assert.equal(status(view),'Saved')
  assert.equal(ws.read(A),'\uFEFF甲\r\n乙雨')
  assert.equal(ws.stats.writes.length,1)
})

async function conflicted(t){
  const ws=workspace(t),host=panel(t,ws)
  ws.put('/work/'+A,'第一行\n旧句')
  const {documentId}=await ws.rpc('openDocument',{path:A})
  const view=await mount(host,documentId)
  view.type('第一行\n手改')
  await drain()
  ws.put('/work/'+A,'第一行\n外改')
  view.click('保存')
  await drain()
  assert.equal(status(view),'自动保存已暂停')
  assert.equal(view.body().value,'第一行\n手改')
  assert.equal(ws.read(A),'第一行\n外改')
  return {ws,host,view,documentId}
}

test('WP05 冲突后切换语言、比较和取消丢弃，新建独立草稿后仍能恢复原稿',async t=>{
  const {ws,host,view,documentId}=await conflicted(t)
  const writes=ws.stats.writes.length
  for(const [lang,paused] of Object.entries({ja:'自動保存を一時停止中',fr:'Enregistrement auto en pause',es:'Guardado automático en pausa',de:'Autospeichern pausiert',ru:'Автосохранение приостановлено',pt:'Salvamento automático pausado'})){
    host.language(lang)
    assert.equal(status(view),paused)
    assert.equal(ws.stats.writes.length,writes)
  }
  host.language('en')
  assert.equal(status(view),'Autosave paused')
  assert.equal(view.button('Save').disabled,true)
  assert.equal(view.find(n=>n.type==='strong').text,'File changed elsewhere')
  view.click('Compare versions')
  view.render()
  await drain()
  assert.deepEqual(view.render().filter(n=>n.type==='mark').map(n=>n.text),['手改','外改'])
  view.click('Back to editor')
  view.click('Discard edits')
  assert.equal(view.button('Cancel')['data-modal-autofocus'],'')
  view.click('Cancel')
  host.language('zh')
  view.click('更多')
  view.click('新建文稿')
  await drain()
  assert.equal(host.tabs.length,2)
  const fresh=host.active.navigation.params.writing
  assert.ok(fresh&&fresh!==documentId)
  const blank=await ws.rpc('snapshot',{documentId:fresh})
  assert.equal(blank.state.text,'')
  assert.equal(blank.state.fresh,true)
  assert.ok(!blank.state.nativeConflict&&!blank.state.error&&!blank.state.dirty)
  await ws.rpc('edit',{documentId:fresh,revision:blank.revision,text:'独立新稿'})
  t.mock.timers.tick(2000)
  await drain()
  assert.equal(view.body().value,'第一行\n手改')
  assert.equal(status(view),'自动保存已暂停')
  assert.equal(ws.stats.writes.length,writes)
  assert.deepEqual([...ws.files.keys()],['/work/'+A])
  await ws.service.dispose()
  const next=ws.start()
  const snapshot=id=>next.request({sessionId:'s',owner:'reopened',action:'snapshot',documentId:id})
  const conflict=await snapshot(documentId),draft=await snapshot(fresh)
  assert.equal(conflict.state.nativeConflict,true)
  assert.equal(conflict.state.text,'第一行\n手改')
  assert.equal(draft.state.text,'独立新稿')
  assert.equal(draft.state.dirty,true)
  assert.equal(ws.read(A),'第一行\n外改')
  assert.equal(ws.stats.writes.length,writes)
})

test('WP06 恢复后覆盖须确认，确认期间磁盘再变时保留双方并提示重新核对',async t=>{
  const {ws,view}=await conflicted(t)
  const writes=ws.stats.writes.length
  await view.click('恢复草稿')
  await drain()
  assert.equal(status(view),'未保存')
  assert.equal(ws.read(A),'第一行\n外改')
  view.click('保存草稿到文件')
  view.render()
  await drain()
  assert.equal(view.button('取消')['data-modal-autofocus'],'')
  ws.put('/work/'+A,'他处再次保存')
  await view.click('覆盖文件')
  assert.ok(view.render().some(n=>n.role==='alert'&&n.text==='版本已变化，请重新核对。'))
  view.click('取消')
  t.mock.timers.tick(1200)
  await drain()
  assert.equal(view.body().value,'第一行\n手改')
  assert.equal(ws.read(A),'他处再次保存')
  assert.equal(ws.stats.writes.length,writes)
})

test('WP07 选稿后文件消失或解码失败，错误在行内，搜索和原稿输入保留',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  ws.put('/work/'+A,'原文')
  ws.put('/work/'+B,'即将移走')
  ws.putBytes('/work/C/story.txt',Buffer.from([0xc3,0x28]))
  const {documentId}=await ws.rpc('openDocument',{path:A})
  const view=await mount(host,documentId)
  view.type('新输入')
  await drain()
  view.click('打开文稿')
  view.render()
  await drain()
  const search=()=>view.find(n=>n['aria-label']==='搜索文稿')
  search().onChange({target:{value:'story'}})
  ws.files.delete('/work/'+B)
  for(const [path,problem] of [[B,'已移动或删除'],['C/story.txt','无法按 UTF-8 读取']]){
    options(view).find(n=>n.title===path).onClick()
    await drain()
    assert.equal(search().value,'story')
    const row=view.find(n=>n.role==='presentation'&&n.text.includes(problem))
    assert.equal(row.children.find(c=>c?.props?.role==='option').props.title,path)
    assert.equal(options(view).find(n=>n['aria-selected']).title,path)
    assert.equal(host.tabs.length,1)
  }
  view.click('刷新列表')
  view.render()
  await drain()
  assert.deepEqual(options(view).map(n=>n.title),[A,'C/story.txt'])
  const escape=()=>view.find(n=>n.type==='section'&&n.onKeyDown).onKeyDown(key('Escape'))
  escape()
  assert.equal(search().value,'')
  escape()
  assert.equal(options(view).length,0)
  assert.equal(view.body().value,'新输入')
  assert.equal(ws.read(A),'原文')
  assert.equal(ws.stats.writes.length,0)
})

test('WP08 冲突时双击另存只转移一份手稿，旧定时器不写回原件',async t=>{
  const {ws,host,view,documentId}=await conflicted(t)
  ws.put('/work/A/story-副本.txt','旧副本')
  const writes=ws.stats.writes.length
  const copy=view.button('另存副本')
  assert.ok(!copy.disabled)
  await Promise.all([copy.onClick(),copy.onClick()])
  await drain()
  t.mock.timers.tick(1800)
  await drain()
  assert.equal(host.tabs.length,2)
  const copyId=host.active.navigation.params.writing
  assert.notEqual(copyId,documentId)
  const {state}=await ws.rpc('snapshot',{documentId:copyId})
  assert.equal(state.path,'A/story-副本 (2).txt')
  assert.equal(state.text,'第一行\n手改')
  assert.equal(ws.read(state.path),state.text)
  assert.equal(ws.read('A/story-副本.txt'),'旧副本')
  assert.equal(ws.read(A),'第一行\n外改')
  assert.equal(view.body().value,ws.read(A))
  assert.ok(!view.render().some(n=>n.className==='kw-recovery kw-warning'))
  assert.deepEqual(ws.stats.writes.slice(writes).map(w=>w.path),['/work/'+state.path])
  assert.equal(host.calls.filter(c=>c.action==='duplicate').length,1)
})

test('WP09 同一稿两个窗口并发提交只接受一个版本，重发保存只写一次',async t=>{
  const ws=workspace(t)
  ws.put('/work/'+A,'底稿')
  const {documentId,revision}=await ws.rpc('openDocument',{path:A})
  const edits=['甲','乙'].map(owner=>({documentId,owner,revision,text:owner+'手改'}))
  const results=await Promise.allSettled(edits.map(edit=>ws.rpc('edit',edit)))
  const accepted=results.findIndex(r=>r.status==='fulfilled')
  assert.ok(accepted>=0)
  assert.equal(results[1-accepted].reason.code,'FS_STALE_VERSION')
  const current=results[accepted].value
  assert.equal(current.state.text,edits[accepted].text)
  assert.equal(ws.read(A),'底稿')
  const save={documentId,owner:edits[accepted].owner,id:'save-once',revision:current.revision}
  const [first,repeat]=await Promise.all([ws.rpc('save',save),ws.rpc('save',save)])
  assert.equal(first.success,true)
  assert.equal(repeat.revision,first.revision)
  await assert.rejects(ws.rpc('save',{documentId,revision,owner:edits[1-accepted].owner}),{code:'FS_STALE_VERSION'})
  assert.equal(ws.stats.writes.length,1)
  assert.equal(ws.read(A),edits[accepted].text)
  assert.equal((await ws.rpc('snapshot',{documentId})).state.text,ws.read(A))
})

test('WP10 未落盘 TXT 草稿首次挂载能直接键入、暂存和撤销',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  const draft=await ws.rpc('newDraft',{extension:'.txt'})
  const view=await mount(host,draft.documentId)
  view.type('# 故事\n我的手稿')
  await drain()
  t.mock.timers.tick(1200)
  await drain()
  assert.equal(status(view),'草稿已暂存')
  const snapshot=()=>ws.rpc('snapshot',{documentId:draft.documentId})
  assert.equal((await snapshot()).state.text,'# 故事\n我的手稿')
  view.body().onKeyDown(key('z',{ctrlKey:true,currentTarget:view.body().ref.current}))
  await drain()
  assert.equal(view.body().value,'')
  assert.equal((await snapshot()).state.text,'')
  assert.equal(ws.stats.writes.length,0)
})

test('WP11 草稿首次命名拒绝非法名称和组词回车，重名建议须再确认',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  ws.put('/work/故事.txt','他人作品')
  const draft=await ws.rpc('newDraft',{extension:'.txt'})
  await ws.rpc('edit',{documentId:draft.documentId,revision:draft.revision,text:'# 故事\n我的手稿'})
  const view=await mount(host,draft.documentId)
  view.click('保存')
  const field=()=>view.find(n=>n['aria-label']==='文稿名称')
  assert.equal(field().value,'故事')
  const enter=()=>field().onKeyDown(key('Enter'))
  for(const [value,hint] of [[' ','请输入文稿名'],['a/b','不含文件夹路径'],['CON','名称不可用']]){
    field().onChange({target:{value}})
    enter()
    assert.ok(field()['aria-invalid'])
    assert.ok(view.render().some(n=>n.role==='alert'&&n.text.includes(hint)))
  }
  view.click('取消')
  assert.equal(view.body().value,'# 故事\n我的手稿')
  view.click('保存')
  field().onKeyDown(key('Enter',{nativeEvent:{isComposing:true}}))
  await drain()
  assert.ok(!host.calls.some(c=>c.action==='save'))
  enter()
  await drain()
  view.click('使用 故事 (2).txt')
  assert.equal(field().value,'故事 (2).txt')
  assert.equal(ws.stats.writes.length,0)
  enter()
  await drain()
  assert.equal(ws.read('故事 (2).txt'),'# 故事\n我的手稿')
  assert.equal(status(view),'已保存')
  assert.equal(ws.read('故事.txt'),'他人作品')
  assert.equal(ws.files.size,2)
  assert.equal(host.tabs.length,1)
  assert.equal(view.title().text,'故事 (2).txt')
  assert.equal((await ws.rpc('snapshot',{documentId:draft.documentId})).state.path,'故事 (2).txt')
})

test('WP12 临时选稿按 Esc 返回后迟到的打开结果不另开标签、不替换原稿',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  ws.put('/work/'+A,'甲')
  ws.put('/work/'+B,'乙')
  const {documentId}=await ws.rpc('openDocument',{path:A})
  const view=await mount(host,documentId)
  view.type('保留输入')
  view.select(0,2)
  view.click('打开文稿')
  view.render()
  await drain()
  const gate=Promise.withResolvers()
  t.after(gate.resolve)
  let opened
  host.beforeReply=(data,result)=>{
    if(data.action==='openDocument'){
      opened=result
      return gate.promise
    }
  }
  options(view).find(n=>n.title===B).onClick()
  await drain()
  assert.equal(opened.state.path,B)
  view.find(n=>n.type==='section'&&n.onKeyDown).onKeyDown(key('Escape'))
  assert.equal(options(view).length,0)
  gate.resolve()
  await drain()
  assert.equal(host.tabs.length,1)
  assert.equal(host.active,view.tab)
  assert.equal(view.body().value,'保留输入')
  assert.equal(status(view),'未保存')
  assert.ok(!view.button('引用').disabled)
  assert.equal(ws.stats.writes.length,0)
  t.mock.timers.tick(600)
  await drain()
  assert.deepEqual([ws.read(A),ws.read(B)],['保留输入','乙'])
})

test('WP13 冲突草稿明确确认覆盖，只写入核对过的版本，重开无残留候选',async t=>{
  const {ws,view,documentId}=await conflicted(t)
  const writes=ws.stats.writes.length
  const version=ws.files.get('/work/'+A).version
  await view.click('恢复草稿')
  view.find(n=>n['data-writing']===documentId).onKeyDownCapture(key('s',{ctrlKey:true}))
  view.render()
  await drain()
  assert.equal(ws.read(A),'第一行\n外改')
  assert.equal(ws.stats.writes.length,writes)
  await view.click('覆盖文件')
  await drain()
  assert.equal(status(view),'已保存')
  assert.equal(view.body().value,'第一行\n手改')
  assert.equal(ws.read(A),view.body().value)
  assert.equal(ws.stats.writes.length,writes+1)
  assert.equal(ws.stats.writes.at(-1).intent.version,version)
  await ws.service.dispose()
  const next=ws.start()
  const {state}=await next.request({sessionId:'s',owner:'new',action:'snapshot',documentId})
  assert.equal(state.text,ws.read(A))
  assert.ok(!state.review&&!state.nativeConflict&&!state.dirty)
})

test('WP14 文件改名后旧名被重用，重放旧保存和迟到手改都不触碰新占用者',async t=>{
  const ws=workspace(t)
  ws.put('/work/'+A,'甲')
  ws.put('/work/'+B,'乙')
  ws.fs.deleteFile=async(path,{version})=>{
    assert.equal(ws.files.get(path).version,version)
    ws.files.delete(path)
  }
  const {documentId,revision}=await ws.rpc('openDocument',{path:A})
  const edited=await ws.rpc('edit',{documentId,revision,text:'甲改'})
  const request={id:'save-old',documentId,revision:edited.revision,path:A}
  const saved=await ws.rpc('save',request)
  const renamed=await ws.rpc('rename',{documentId,revision:saved.revision,name:'春天'})
  assert.equal(renamed.documentId,documentId)
  assert.equal(renamed.state.path,'A/春天.txt')
  assert.equal(ws.read(A),undefined)
  ws.put('/work/'+A,'新的同名作品')
  const occupant=await ws.rpc('openDocument',{path:A})
  assert.notEqual(occupant.documentId,documentId)
  const writes=ws.stats.writes.length
  const old=await ws.rpc('save',request)
  assert.equal(old.revision,saved.revision)
  await assert.rejects(ws.rpc('edit',{documentId,revision:saved.revision,text:'旧输入'}),{code:'FS_STALE_VERSION'})
  await assert.rejects(ws.rpc('save',{documentId,revision:renamed.revision,path:A}),{code:'FS_STALE_VERSION'})
  assert.equal(ws.stats.writes.length,writes)
  const latest=await ws.rpc('edit',{documentId,revision:renamed.revision,text:'甲继续写'})
  await ws.rpc('save',{documentId,revision:latest.revision,path:renamed.state.path})
  assert.deepEqual([ws.read(A),ws.read(B),ws.read('A/春天.txt')],['新的同名作品','乙','甲继续写'])
  assert.equal(ws.stats.writes.length,writes+1)
})

test('WP15 独立选稿页重选已打开稿，复用原页及选区，移除空页不强制保存',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  ws.put('/work/'+A,'甲')
  ws.put('/work/'+B,'乙')
  const left=await mount(host,(await ws.rpc('openDocument',{path:A})).documentId)
  left.type('正在改甲')
  left.select(0,2)
  await drain()
  const right=await mount(host,(await ws.rpc('openDocument',{path:B})).documentId)
  const picker=await mount(host)
  assert.equal(host.tabs.length,3)
  options(picker).find(n=>n.title===A).onClick()
  await drain()
  assert.deepEqual(host.tabs,[left.tab,right.tab])
  assert.equal(host.active,left.tab)
  assert.equal(left.body().value,'正在改甲')
  assert.equal(status(left),'未保存')
  assert.ok(!left.button('引用').disabled)
  assert.equal(right.body().value,'乙')
  assert.equal(ws.stats.writes.length,0)
  assert.equal((await ws.rpc('directory')).documents.length,2)
})

test('WP16 重启后同名磁盘文件和未保存草稿分别可选，继续编辑只取原草稿',async t=>{
  const ws=workspace(t)
  const {documentId,revision,state}=await ws.rpc('newDraft',{extension:'.txt'})
  const typed=await ws.rpc('edit',{documentId,revision,text:'草稿预览'})
  await ws.rpc('hide',{documentId,revision:typed.revision})
  await ws.service.dispose()
  ws.put('/work/'+state.path,'后来创建的作品')
  const next=ws.start()
  const host=panel(t,{service:next})
  const picker=await mount(host)
  const rows=options(picker)
  assert.deepEqual(rows.map(n=>n.title),[state.path,state.path])
  const draft=rows.find(n=>n.text.includes('草稿预览'))
  assert.ok(draft.text.includes('继续编辑'))
  draft.onClick()
  await drain()
  picker.render()
  await drain()
  assert.equal(picker.body().value,'草稿预览')
  assert.equal(picker.title()['data-writing-title'],documentId)
  assert.ok(!host.calls.some(c=>c.action==='openDocument'))
  t.mock.timers.tick(1200)
  await drain()
  assert.equal(ws.read(state.path),'后来创建的作品')
  assert.equal(ws.stats.writes.length,0)
})

test('WP17 TXT 改名只更新路径，保留原页手改历史，撤销重做不恢复旧文件名',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  ws.put('/work/'+A,'原稿')
  ws.fs.deleteFile=async(path,{version})=>{
    assert.equal(ws.files.get(path).version,version)
    ws.files.delete(path)
  }
  const {documentId}=await ws.rpc('openDocument',{path:A})
  const view=await mount(host,documentId)
  view.type('原稿加一句')
  await drain()
  t.mock.timers.tick(600)
  await drain()
  assert.equal(ws.read(A),'原稿加一句')
  const {revision}=await ws.rpc('snapshot',{documentId})
  await ws.rpc('rename',{documentId,revision,name:'改名后'})
  await drain()
  const path='A/改名后.txt'
  assert.equal(view.title().text,'改名后.txt')
  const step=async shiftKey=>{
    const el=view.body()
    el.onKeyDown(key('z',{ctrlKey:true,shiftKey,currentTarget:el.ref.current}))
    await drain()
    t.mock.timers.tick(600)
    await drain()
    assert.equal(ws.read(A),undefined)
    assert.equal(view.title().text,'改名后.txt')
  }
  await step(false)
  assert.equal(view.body().value,'原稿')
  assert.equal(ws.read(path),'原稿')
  await step(true)
  assert.equal(view.body().value,'原稿加一句')
  assert.equal(ws.read(path),'原稿加一句')
})

test('八语只切换草稿显示名，用户命名与自动保存、另存副本相互独立',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  const {documentId}=await ws.rpc('newDraft',{extension:'.txt',locale:'ja'})
  const view=await mount(host,documentId)
  const snapshot=async()=>(await ws.rpc('snapshot',{documentId})).state
  const original=(await snapshot()).path
  view.type('未保存 · essay')
  await drain()
  for(const [lang,label] of Object.entries({zh:'未命名',en:'Untitled',ja:'無題',fr:'Sans titre',es:'Sin título',de:'Ohne Titel',ru:'Без названия',pt:'Sem título'})){
    host.language(lang)
    assert.equal(view.title().text,'● '+label+'.txt')
    assert.equal(view.body().value,'未保存 · essay')
    t.mock.timers.tick(1500)
    await drain()
    const state=await snapshot()
    assert.equal(state.path,original)
    assert.ok(state.fresh&&state.dirty)
    assert.equal(ws.stats.writes.length,0)
  }
  host.language('fr')
  view.click('Ouvrir un manuscrit')
  await drain()
  view.click('← Retour à Sans titre.txt')
  view.click('Enregistrer')
  const field=view.find(n=>n['aria-label']==='Nom du manuscrit')
  field.onChange({target:{value:'Sans titre'}})
  host.language('de')
  const renamed=view.find(n=>n['aria-label']==='Manuskriptname')
  assert.equal(renamed.value,'Sans titre')
  renamed.onKeyDown(key('Enter'))
  await drain()
  assert.equal(ws.read('Sans titre.txt'),'未保存 · essay')
  host.language('ja')
  assert.equal(view.title().text,'Sans titre.txt')
  view.type('第二版')
  await drain()
  t.mock.timers.tick(1500)
  await drain()
  assert.equal(ws.read('Sans titre.txt'),'第二版')
  host.language('fr')
  view.click('Plus')
  view.click('Enregistrer une copie')
  await drain()
  assert.equal(ws.read('Sans titre-copie.txt'),'第二版')
  assert.equal(ws.read('Sans titre.txt'),'第二版')
})

test('WP18 发送阶段冻结窗口活动稿，切页与重复回执不改目标，独立选稿页无默认稿',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  const leftPath='A/story.txt',rightPath='B/story.txt'
  ws.put('/work/'+leftPath,'甲稿')
  ws.put('/work/'+rightPath,'乙稿')
  const a=await ws.rpc('openDocument',{path:leftPath})
  const b=await ws.rpc('openDocument',{path:rightPath})
  const left=await mount(host,a.documentId),right=await mount(host,b.documentId)
  const focus=view=>{
    host.activate(view.tab)
    view.render().find(n=>n.onFocusCapture).onFocusCapture()
  }
  focus(left)
  const sent=()=>host.calls.filter(c=>c.action==='submitted')
  // Only the local public SessionFace supplies an unambiguous request ID.
  let serial=0
  const inputs=new Map()
  const face={
    sessionId:'s',
    beginSubmission(input){
      const requestId='local-'+(++serial)
      const handle=Object.freeze({requestId,abandon(){inputs.delete(handle)}})
      inputs.set(handle,input)
      return handle
    },
  }
  const nativeBegin=face.beginSubmission
  host.session=face
  const observer={sessionId:'s'}
  const observe=()=>host.mountSlot('conversation.input.left',observer)
  assert.deepEqual(observe(),[])
  await drain()
  assert.equal(sent().length,0)
  const revision=(await ws.rpc('snapshot',{documentId:a.documentId})).revision

  const first=face.beginSubmission({mode:'queue',text:'润色当前稿',attachments:[],onAccept:()=>{}})
  // Receipt arrives after the user has switched tabs and typed in another document.
  focus(right)
  right.type('乙输入')
  await drain()
  inputs.get(first).onAccept()
  await drain(); await drain()
  assert.equal(sent().length,1)
  assert.equal(sent()[0].rpcId,first.requestId)
  assert.equal(sent()[0].targetId,a.documentId,'送达回执仍使用发送阶段冻结的窗口活动稿')
  assert.equal(sent()[0].sentRevision,revision)
  assert.equal(sent()[0].pristine,false)
  assert.ok(sent()[0].windowId)
  const before=sent().length
  assert.equal(Object.isFrozen(first),true,'原生 handle 保留')
  assert.equal(Reflect.ownKeys(first).join(','),'requestId,abandon','原生 handle 不加观察字段')
  inputs.get(first).onAccept()
  inputs.get(first).onAccept()
  observe(); observe()
  await drain()
  assert.equal(sent().length,before,'同一回执不得重发')

  ws.service.turn('s',true)
  ws.service.message('s',{source:{rpcId:first.requestId},content:[{text:'润色当前稿'}]})
  const firstState=await ws.service.route('s',{action:'state'},{tool:true})
  assert.equal(firstState.active_document_id,a.documentId)
  await ws.service.guard('s',['/work/'+leftPath])
  await ws.service.guard('s',['/work/'+rightPath])
  ws.service.turn('s',false)

  // The next native submission captures the now-active document.
  const second=face.beginSubmission({mode:'queue',text:'润色当前稿',attachments:[],onAccept:()=>{}})
  inputs.get(second).onAccept()
  await drain(); await drain()
  assert.deepEqual(sent().map(c=>[c.rpcId,c.targetId]),[[first.requestId,a.documentId],[second.requestId,b.documentId]])
  ws.service.turn('s',true)
  ws.service.message('s',{source:{rpcId:second.requestId},content:[{text:'润色当前稿'}]})
  const secondState=await ws.service.route('s',{action:'state'},{tool:true})
  assert.equal(secondState.active_document_id,b.documentId)
  await ws.service.guard('s',['/work/'+rightPath])
  await ws.service.guard('s',['/work/'+leftPath])
  ws.service.turn('s',false)

  // A discarded submission and a retry get distinct IDs. Only the retry is accepted.
  const failed=face.beginSubmission({mode:'queue',text:'润色当前稿',attachments:[]})
  failed.abandon?.()
  const retried=face.beginSubmission({mode:'queue',text:'润色当前稿',attachments:[],onAccept:()=>{}})
  assert.notEqual(failed.requestId,retried.requestId)
  inputs.get(retried).onAccept()
  await drain(); await drain()
  assert.equal(sent().length,3)
  assert.equal(sent().at(-1).rpcId,retried.requestId)
  assert.equal(sent().at(-1).targetId,b.documentId)
  ws.service.turn('s',true)
  ws.service.message('s',{source:{rpcId:retried.requestId},content:[{text:'润色当前稿'}]})
  assert.equal((await ws.service.route('s',{action:'state'},{tool:true})).active_document_id,b.documentId)
  ws.service.turn('s',false)

  // The observer can be unmounted while a prompt is in flight. Its property
  // layer is restored, and a late confirmation is not reported or fabricated
  // from the tab focused at execution time.
  const sentBeforeUnmount=sent().length
  const pending=face.beginSubmission({mode:'queue',text:'润色当前稿',attachments:[],onAccept:()=>{}})
  focus(right)
  host.unmountSlot('conversation.input.left')
  assert.equal(Object.hasOwn(face,'beginSubmission'),true,'原对象自有属性保留')
  assert.equal(face.beginSubmission,nativeBegin,'还原原生提交方法')
  inputs.get(pending).onAccept()
  await drain(); await drain()
  assert.equal(sent().length,sentBeforeUnmount,'卸载后迟到确认不再登记')
  // A replacement SessionFace with the same id must release the old layer.
  const beforeRemount=face.beginSubmission
  observe(); await drain()
  assert.notEqual(face.beginSubmission,beforeRemount)
  host.session={sessionId:'s',beginSubmission:nativeBegin}
  observe();await drain()
  assert.equal(face.beginSubmission,nativeBegin)
  assert.notEqual(host.session.beginSubmission,nativeBegin)
  host.unmountSlot('conversation.input.left')
  assert.equal(host.session.beginSubmission,beforeRemount,'卸载恢复自身装饰前的层')
  host.session=face

  // Focusing an independent picker leaves no default modification target.
  observe(); await drain()
  const picker=await mount(host,'')
  host.activate(picker.tab)
  picker.render().find(n=>n.onFocusCapture).onFocusCapture()
  const third=face.beginSubmission({mode:'steer',text:'润色当前稿',attachments:[],onAccept:()=>{}})
  inputs.get(third).onAccept()
  await drain(); await drain()
  assert.equal(sent().at(-1).rpcId,third.requestId)
  assert.equal(sent().at(-1).targetId,null)
  ws.service.turn('s',true)
  ws.service.message('s',{source:{rpcId:third.requestId},content:[{text:'润色当前稿'}]})
  const pickerState=await ws.service.route('s',{action:'state'},{tool:true})
  assert.equal(pickerState.active_document_id,null)
  assert.equal(pickerState.status,'无默认稿，可按 document_id 选择')
  await assert.rejects(ws.service.route('s',{action:'undo'},{tool:true}),/明确目标/)
  for(const [doc,path] of [[a,leftPath],[b,rightPath]]){
    const selected=await ws.service.route('s',{action:'state',document_id:doc.documentId},{tool:true})
    assert.equal(selected.active_document_id,null)
    assert.equal(selected.path,path)
    await ws.service.guard('s',['/work/'+path])
  }
  ws.service.turn('s',false)
  assert.equal(ws.stats.writes.length,0)
  assert.equal(ws.read(leftPath),'甲稿')
  assert.equal(ws.read(rightPath),'乙稿')
  assert.equal((await ws.rpc('snapshot',{documentId:b.documentId})).state.text,'乙输入')
})

test('WP19 工具栏按轮撤销与重做 AI 修改，合并同轮写入并保留手改和其他稿',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  const path='A/story.txt',other='B/story.txt'
  ws.put('/work/'+path,'旧\n中\n尾')
  ws.put('/work/'+other,'另一稿')
  const doc=await ws.rpc('openDocument',{path}),peer=await ws.rpc('openDocument',{path:other})
  const view=await mount(host,doc.documentId),far=await mount(host,peer.documentId)
  host.activate(view.tab)
  view.render()
  const aiWrite=async(text,id)=>{
    const begin=await ws.service.execute('s',{action:'nativeBegin',id,path,turnId:'turn-1',documentId:doc.documentId})
    assert.equal(begin.success,true,begin.error)
    ws.put('/work/'+path,text)
    const end=await ws.service.execute('s',{action:'nativeEnd',id,version:ws.files.get('/work/'+path).version,documentId:doc.documentId})
    assert.equal(end.success,true,end.error)
    await drain(); view.render()
  }
  await aiWrite('新\n中\n尾','first')
  view.type('新\n中手改\n尾')
  await drain(); view.render()
  await aiWrite('新二\n中手改\n尾','second')
  assert.equal(view.body().value,'新二\n中手改\n尾')
  assert.equal(ws.read(path),'新二\n中手改\n尾')
  assert.equal(view.button('撤销 AI 修改').disabled,false)
  assert.equal(view.button('重做 AI 修改').disabled,true)
  const writes=ws.stats.writes.length

  await view.click('撤销 AI 修改')
  await drain(); await drain()
  t.mock.timers.tick(800)
  await drain(); view.render()
  assert.equal(view.body().value,'旧\n中手改\n尾','一次撤销还原整轮 AI 修改并保留手改')
  assert.equal(ws.read(path),'旧\n中手改\n尾')
  assert.match(status(view),/已保存/)
  assert.equal(view.button('重做 AI 修改').disabled,false)
  assert.deepEqual(ws.stats.writes.slice(writes).map(w=>w.path),['/work/'+path])
  assert.equal(far.body().value,'另一稿')
  assert.equal(ws.read(other),'另一稿')
  assert.match(status(far),/已保存/)

  await view.click('重做 AI 修改')
  await drain(); await drain()
  t.mock.timers.tick(800)
  await drain(); view.render()
  assert.equal(view.body().value,'新二\n中手改\n尾')
  assert.equal(ws.read(path),'新二\n中手改\n尾')
  assert.match(status(view),/已保存/)
  assert.equal(view.button('撤销 AI 修改').disabled,false)
  assert.deepEqual(ws.stats.writes.slice(writes).map(w=>w.path),['/work/'+path,'/work/'+path])
  assert.equal(far.body().value,'另一稿')
  assert.equal(ws.read(other),'另一稿')
  assert.deepEqual(host.calls.filter(c=>['undo','redo'].includes(c.action)).map(c=>[c.action,c.documentId]),
    [['undo',doc.documentId],['redo',doc.documentId]])
})

test('WP20 关闭只处理所选稿，失败时保留草稿并重开该稿，其他稿不受影响',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  const path='A/story.txt',other='B/story.txt'
  ws.put('/work/'+path,'甲')
  ws.put('/work/'+other,'乙')
  const a=await ws.rpc('openDocument',{path}),b=await ws.rpc('openDocument',{path:other})
  const va=await mount(host,a.documentId),vb=await mount(host,b.documentId)
  va.type('甲手改'); vb.type('乙手改')
  await drain(); va.render(); vb.render()
  assert.equal(status(va),'未保存')
  assert.equal(status(vb),'未保存')
  // 未切走：甲是关闭时的活动稿，乙虽打开但未被使用。已切走的焦点边界见覆盖清单。
  host.activate(va.tab)
  assert.equal(host.active,va.tab)

  const write=ws.fs.writeText
  let fail=true
  ws.fs.writeText=(...args)=>{
    if(fail&&args[0]==='/work/'+path)throw Error('磁盘只读')
    return write(...args)
  }
  host.closeTab(va.tab)
  for(let i=0;i<6;i++)await drain()
  assert.equal(ws.read(path),'甲')
  assert.equal(ws.read(other),'乙')
  assert.equal(ws.stats.writes.length,0)
  assert.equal(host.tabs.length,2)
  assert.equal(host.tabs.includes(va.tab),false)
  const reopened=host.tabs.find(tab=>tab!==vb.tab)
  assert.ok(reopened,'保存失败后重新展开原稿')
  assert.equal(reopened.navigation.params.writing,a.documentId)
  assert.equal(host.active,reopened,'用户未切走时恢复原稿视图并保持活动')
  assert.equal(host.active===vb.tab,false)
  assert.equal(host.tabs.includes(vb.tab),true)
  const failed=await ws.rpc('snapshot',{documentId:a.documentId})
  assert.equal(failed.state.text,'甲手改')
  assert.equal(failed.state.dirty,true)
  assert.match(failed.state.status,/核对|只读|保存/)
  const kept=await ws.rpc('snapshot',{documentId:b.documentId})
  assert.equal(kept.state.text,'乙手改')
  assert.equal(kept.state.dirty,true)
  assert.equal(kept.hidden,false)
  assert.equal(vb.body().value,'乙手改')
  assert.match(status(vb),/未保存/)
  assert.ok(host.calls.filter(c=>c.action==='save').every(c=>c.documentId===a.documentId))

  const restored=host.mount(reopened)
  restored.render()
  await drain()
  assert.equal(restored.body().value,'甲手改','重开标签继续显示未保存草稿')
  fail=false
  host.closeTab(reopened)
  for(let i=0;i<6;i++)await drain()
  ws.fs.writeText=write
  assert.equal(ws.read(path),'甲手改')
  assert.equal(ws.read(other),'乙')
  assert.deepEqual(ws.stats.writes.map(w=>w.path),['/work/'+path])
  assert.deepEqual(host.tabs,[vb.tab])
  assert.equal(host.active,vb.tab,'成功关闭活动稿后焦点交给仍在使用的另一稿')
  assert.equal(vb.body().value,'乙手改')
  assert.match(status(vb),/未保存/)
  assert.equal((await ws.rpc('snapshot',{documentId:a.documentId})).hidden,true)
  const remaining=await ws.rpc('snapshot',{documentId:b.documentId})
  assert.equal(remaining.hidden,false)
  assert.equal(remaining.state.text,'乙手改')
  assert.equal(remaining.state.dirty,true)
  assert.ok(host.calls.filter(c=>c.action==='save').every(c=>c.documentId===a.documentId))
})

test('WP21 切到乙后后台关闭甲保存失败，不抢焦点且甲草稿可取回',async t=>{
  const ws=workspace(t),host=panel(t,ws)
  const path='A/story.txt',other='B/story.txt'
  ws.put('/work/'+path,'甲')
  ws.put('/work/'+other,'乙')
  const a=await ws.rpc('openDocument',{path}),b=await ws.rpc('openDocument',{path:other})
  const va=await mount(host,a.documentId),vb=await mount(host,b.documentId)
  va.type('甲手改'); vb.type('乙手改')
  await drain(); va.render(); vb.render()
  // 已切走：乙是关闭后台甲时的活动页。
  host.activate(vb.tab)
  assert.equal(host.active,vb.tab)
  const write=ws.fs.writeText
  ws.fs.writeText=(...args)=>{
    if(args[0]==='/work/'+path)throw Error('磁盘只读')
    return write(...args)
  }
  host.closeTab(va.tab)
  for(let i=0;i<6;i++)await drain()
  assert.equal(host.tabs.length,1,'已切走时关闭失败不重新展开甲，焦点留在乙')
  assert.equal(host.tabs[0]===vb.tab,true,'仅保留乙标签')
  assert.equal(host.active===vb.tab,true,'活动乙时后台甲关闭失败不得抢焦点')
  assert.equal(ws.stats.writes.length,0,'失败关闭与保留草稿都不写入磁盘')
  assert.deepEqual([ws.read(path),ws.read(other)],['甲','乙'])
  const failed=await ws.rpc('snapshot',{documentId:a.documentId})
  assert.equal(failed.state.text,'甲手改','甲的草稿保留')
  assert.equal(failed.state.dirty,true)
  assert.match(failed.state.status,/核对|只读|保存/)
  const kept=await ws.rpc('snapshot',{documentId:b.documentId})
  assert.equal(kept.state.text,'乙手改')
  assert.equal(kept.state.dirty,true)
  assert.equal(kept.hidden,false)
  assert.equal(vb.body().value,'乙手改')
  assert.match(status(vb),/未保存/)
  assert.ok(host.calls.filter(c=>c.action==='save').every(c=>c.documentId===a.documentId),'后台失败不触发对乙的保存')
  // 甲可取回：用户经乙的「打开文稿」重新选择甲，恢复未保存草稿且不覆盖磁盘。
  ws.fs.writeText=write
  vb.click('打开文稿')
  vb.render()
  await drain()
  const row=options(vb).find(n=>n.title===path)
  assert.ok(row,'甲仍在工作区列表中可取回')
  row.onClick()
  for(let i=0;i<4;i++)await drain()
  assert.equal(host.tabs.length,2)
  const reopened=host.tabs.find(tab=>tab!==vb.tab)
  assert.equal(reopened.navigation.params.writing,a.documentId)
  assert.equal(host.active,reopened,'用户主动打开甲后聚焦甲')
  const restored=host.mount(reopened)
  restored.render()
  await drain()
  assert.equal(restored.body().value,'甲手改','取回甲显示未保存草稿')
  assert.equal(restored.title()['data-writing-title'],a.documentId)
  assert.equal(vb.body().value,'乙手改','取回甲不改变乙的正文和草稿')
  assert.equal((await ws.rpc('snapshot',{documentId:b.documentId})).state.dirty,true)
  assert.deepEqual([ws.read(path),ws.read(other)],['甲','乙'])
  assert.equal(ws.stats.writes.length,0)
  host.dispose()
  await ws.service.dispose()
  for(let i=0;i<3;i++)await drain()
})

test('WP22 关闭甲途中切到乙继续输入，保存失败后不抢回乙的焦点',{timeout:15000},async t=>{
  const ws=workspace(t),host=panel(t,ws)
  const path='A/story.txt',other='B/story.txt'
  ws.put('/work/'+path,'甲')
  ws.put('/work/'+other,'乙')
  const a=await ws.rpc('openDocument',{path}),b=await ws.rpc('openDocument',{path:other})
  const va=await mount(host,a.documentId),vb=await mount(host,b.documentId)
  va.type('甲手改'); vb.type('乙手改')
  await drain(); va.render(); vb.render()
  host.activate(va.tab)
  va.render()
  assert.equal(host.active,va.tab)
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  t.after(gate.resolve)
  const write=ws.fs.writeText
  ws.fs.writeText=async(...args)=>{
    if(args[0]==='/work/'+path){
      started.resolve()
      await gate.promise
      throw Error('磁盘只读')
    }
    return write(...args)
  }
  host.closeTab(va.tab)
  await started.promise
  await drain()
  assert.equal(host.active,vb.tab,'宿主移除甲后暂落乙')
  // 关闭的保存结果返回前，用户切到乙并继续输入。
  host.activate(vb.tab)
  vb.type('乙手改续')
  vb.render()
  await drain()
  gate.resolve()
  for(let i=0;i<8;i++)await drain()
  assert.equal(host.tabs.length,1,'切走后不重新展开甲标签')
  assert.equal(host.tabs[0]===vb.tab,true,'仅保留乙标签')
  assert.equal(host.active===vb.tab,true,'保存失败发生在切走之后，不抢回焦点')
  assert.equal(vb.body().value,'乙手改续')
  assert.match(status(vb),/未保存/)
  const failed=await ws.rpc('snapshot',{documentId:a.documentId})
  assert.equal(failed.state.text,'甲手改')
  assert.equal(failed.state.dirty,true)
  const kept=await ws.rpc('snapshot',{documentId:b.documentId})
  assert.equal(kept.state.text,'乙手改续')
  assert.equal(kept.state.dirty,true)
  assert.equal(kept.hidden,false)
  assert.deepEqual([ws.read(path),ws.read(other)],['甲','乙'])
  assert.equal(ws.stats.writes.length,0)
  assert.ok(host.calls.filter(c=>c.action==='save').every(c=>c.documentId===a.documentId))
  ws.fs.writeText=write
  host.dispose()
  await ws.service.dispose()
  for(let i=0;i<3;i++)await drain()
})

test('WP23 关闭保存未决时切走会话，不在甲所在会话跨会话激活甲',{timeout:15000},async t=>{
  const ws=workspace(t),host=panel(t,ws)
  const path='A/story.txt',other='B/story.txt'
  ws.put('/work/'+path,'甲')
  ws.put('/work/'+other,'乙')
  const a=await ws.rpc('openDocument',{path}),b=await ws.rpc('openDocument',{path:other})
  const va=await mount(host,a.documentId),vb=await mount(host,b.documentId)
  va.type('甲手改'); vb.type('乙手改')
  await drain(); va.render(); vb.render()
  host.activate(va.tab)
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  t.after(gate.resolve)
  const write=ws.fs.writeText
  ws.fs.writeText=async(...args)=>{
    if(args[0]==='/work/'+path){
      started.resolve()
      await gate.promise
      throw Error('磁盘只读')
    }
    return write(...args)
  }
  host.closeTab(va.tab)
  await started.promise
  await drain()
  // 保存未决时用户切到另一个会话，甲所在会话不再在屏幕上。
  host.showSession('other')
  gate.resolve()
  for(let i=0;i<8;i++)await drain()
  assert.equal(host.tabs.length,1,'切走会话后不在甲所在会话重新展开标签')
  assert.equal(host.tabs[0]===vb.tab,true,'仅保留乙标签')
  assert.ok(host.calls.filter(c=>c.action==='save').every(c=>c.documentId===a.documentId))
  const failed=await ws.rpc('snapshot',{documentId:a.documentId})
  assert.equal(failed.state.text,'甲手改')
  assert.equal(failed.state.dirty,true)
  const kept=await ws.rpc('snapshot',{documentId:b.documentId})
  assert.equal(kept.state.text,'乙手改')
  assert.equal(kept.state.dirty,true)
  assert.deepEqual([ws.read(path),ws.read(other)],['甲','乙'])
  assert.equal(ws.stats.writes.length,0)
  ws.fs.writeText=write
  host.dispose()
  await ws.service.dispose()
  for(let i=0;i<3;i++)await drain()
})

function seeded(seed){
  let state=seed>>>0
  return ()=>{
    state=(state+0x6D2B79F5)>>>0
    let t=state
    t=Math.imul(t^(t>>>15),t|1)
    t^=t+Math.imul(t^(t>>>7),t|61)
    return ((t^(t>>>14))>>>0)/4294967296
  }
}
function propertySeed(){
  const raw=process.env.TEST_SEED
  if(raw===undefined)return 0x5eed1234
  if(!/^\d+$/.test(raw)||Number(raw)>0xFFFFFFFF)throw Error('TEST_SEED 须为十进制 uint32')
  return Number(raw)
}

test('Property 随机切页与后台关闭失败保持活动稿、双稿草稿和磁盘隔离',{timeout:15000},async t=>{
  const seed=propertySeed(),random=seeded(seed)
  const plans=[
    {activeIsA:false,failSave:true,switchDuringSave:false},
    {activeIsA:false,failSave:true,switchDuringSave:false},
    {activeIsA:true,failSave:true,switchDuringSave:false},
    {activeIsA:true,failSave:true,switchDuringSave:true},
    {activeIsA:true,failSave:false,switchDuringSave:false},
    {activeIsA:false,failSave:false,switchDuringSave:false},
  ]
  for(let i=plans.length-1;i>0;i--){
    const j=Math.floor(random()*(i+1))
    ;[plans[i],plans[j]]=[plans[j],plans[i]]
  }
  for(const [sample,plan] of plans.entries()){
    const aText='甲改'+sample+'-'+Math.floor(random()*10000)
    const bText='乙改'+sample+'-'+Math.floor(random()*10000)
    const openBFirst=random()<0.5
    const params={...plan,aText,bText,openBFirst}
    const where=what=>`seed=${seed} sample=${sample} ${what} case=${JSON.stringify(params)}`
    const ws=workspace(t),host=panel(t,ws)
    const path=A,other=B
    ws.put('/work/'+path,'甲原')
    ws.put('/work/'+other,'乙原')
    const a=await ws.rpc('openDocument',{path}),b=await ws.rpc('openDocument',{path:other})
    let va,vb
    if(openBFirst){vb=await mount(host,b.documentId);va=await mount(host,a.documentId)}
    else{va=await mount(host,a.documentId);vb=await mount(host,b.documentId)}
    va.type(aText); vb.type(bText)
    await drain(); va.render(); vb.render()
    const active=plan.activeIsA?va:vb
    host.activate(active.tab)
    active.render()
    const write=ws.fs.writeText
    const gate=Promise.withResolvers(),started=Promise.withResolvers()
    t.after(gate.resolve)
    ws.fs.writeText=async(...args)=>{
      if(plan.failSave&&args[0]==='/work/'+path){
        started.resolve()
        await gate.promise
        throw Error('磁盘只读')
      }
      return write(...args)
    }
    host.closeTab(va.tab)
    if(plan.failSave)await started.promise
    else for(let i=0;i<4;i++)await drain()
    if(plan.switchDuringSave){
      host.activate(vb.tab)
      vb.type(bText)
      vb.render()
      await drain()
    }
    gate.resolve()
    for(let i=0;i<8;i++)await drain()
    assert.equal(host.tabs.includes(vb.tab),true,where('乙标签保留'))
    assert.equal(vb.body().value,bText,where('乙正文保留'))
    const kept=await ws.rpc('snapshot',{documentId:b.documentId})
    assert.equal(kept.state.text,bText,where('乙草稿保留'))
    assert.equal(kept.state.dirty,true,where('乙仍为未保存'))
    assert.equal(kept.hidden,false,where('乙不被隐藏'))
    if(plan.failSave){
      assert.deepEqual([ws.read(path),ws.read(other)],['甲原','乙原'],where('失败不写入任一磁盘文件'))
      const failed=await ws.rpc('snapshot',{documentId:a.documentId})
      assert.equal(failed.state.text,aText,where('甲草稿保留'))
      assert.equal(failed.state.dirty,true,where('甲仍为未保存'))
      assert.ok(host.calls.filter(c=>c.action==='save').every(c=>c.documentId===a.documentId),where('失败不触发对乙的保存'))
      if(plan.activeIsA&&!plan.switchDuringSave){
        assert.equal(host.tabs.length,2,where('未切走时恢复甲标签'))
        const reopened=host.tabs.find(tab=>tab!==vb.tab)
        assert.equal(reopened?.navigation.params.writing,a.documentId,where('恢复的是甲'))
        assert.equal(host.active,reopened,where('未切走时恢复原稿视图并保持活动'))
        const restored=host.mount(reopened)
        restored.render(); await drain()
        assert.equal(restored.body().value,aText,where('恢复的甲显示草稿'))
        assert.equal(ws.stats.writes.length,0,where('失败关闭无成功写入'))
      }else{
        assert.deepEqual(host.tabs,[vb.tab],where('切走后不重新展开甲'))
        assert.equal(host.active,vb.tab,where('切走后乙保持活动'))
        assert.equal(ws.stats.writes.length,0,where('失败关闭无成功写入'))
        if(!plan.activeIsA){
          ws.fs.writeText=write
          vb.click('打开文稿')
          vb.render(); await drain()
          const row=options(vb).find(n=>n.title===path)
          assert.ok(row,where('甲仍在列表可取回'))
          row.onClick()
          for(let i=0;i<4;i++)await drain()
          const reopened=host.tabs.find(tab=>tab!==vb.tab)
          assert.equal(reopened?.navigation.params.writing,a.documentId,where('主动重开取回同一甲文稿'))
          const restored=host.mount(reopened)
          restored.render(); await drain()
          assert.equal(restored.body().value,aText,where('取回甲显示草稿'))
          assert.deepEqual([ws.read(path),ws.read(other)],['甲原','乙原'],where('取回草稿不改磁盘'))
          assert.equal(ws.stats.writes.length,0,where('取回不产生写入'))
        }
      }
    }else{
      assert.deepEqual(host.tabs,[vb.tab],where('成功关闭甲后只留乙标签'))
      assert.equal(host.active,vb.tab,where('成功关闭后乙保持活动'))
      assert.deepEqual([ws.read(path),ws.read(other)],[aText,'乙原'],where('成功关闭只保存甲'))
      assert.deepEqual(ws.stats.writes.map(w=>w.path),['/work/'+path],where('成功关闭只写一次甲'))
      assert.equal((await ws.rpc('snapshot',{documentId:a.documentId})).hidden,true,where('成功关闭隐藏甲'))
    }
    ws.fs.writeText=write
    host.dispose()
    await ws.service.dispose()
    for(let i=0;i<3;i++)await drain()
  }
})
