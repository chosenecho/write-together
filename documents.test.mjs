import test from 'node:test'
import assert from 'node:assert/strict'
import {Manuscripts} from './service.mjs'
import {nativeBridge} from './native.mjs'
import {fixture} from './tests/helpers/workspace.mjs'

function setup(t){
  const {ctx,control}=fixture()
  ctx.fs.deleteFile=async(file,{version})=>{
    assert.equal(version,control.files.get(file).version)
    control.files.delete(file)
  }
  ctx.workspaceFiles.scopeOf=id=>['s','b'].includes(id)?{sessionId:id,roots:[{host:{kind:'local'},rootDir:'/work'}]}:undefined
  control.put('/work/A/story.md','alpha')
  control.put('/work/B/story.md','beta')
  const table=new Map()
  table.put=async(k,v)=>table.set(k,structuredClone(v))
  const start=()=>{
    const service=new Manuscripts(ctx,table)
    t.after(()=>service.dispose())
    return service
  }
  const service=start()
  const rpc=(action,options={})=>service.request({action,sessionId:'s',owner:'tab',id:crypto.randomUUID(),...options})
  const open=path=>rpc('openDocument',{path})
  return {ctx,control,service,table,start,rpc,open}
}

test('同会话两篇同名稿按实际目标去重，订阅、输入、保存和回执独立',async t=>{
  const {control,service,rpc,open}=setup(t)
  const [a,b,again]=await Promise.all([open('A/story.md'),open('B/story.md'),open('./A/story.md')])
  assert.ok(a.documentId)
  assert.notEqual(a.documentId,b.documentId)
  assert.equal(a.documentId,again.documentId)
  const abort=new AbortController()
  const stream=service.watch({sessionId:'s',owner:'tab',documentId:b.documentId},abort.signal)
  const frame=(await stream.next()).value
  assert.equal(frame.state.text,'beta')
  const edit=(draft,text)=>rpc('edit',{id:'same',documentId:draft.documentId,revision:draft.revision,text})
  const first=await edit(a,'new alpha')
  await assert.rejects(rpc('save',{documentId:b.documentId,revision:first.revision}),{code:'FS_STALE_VERSION'})
  const second=await edit(b,'new beta')
  assert.equal((await stream.next()).value.state.text,'new beta')
  await rpc('save',{documentId:b.documentId,revision:second.revision})
  assert.equal(control.files.get('/work/B/story.md').text,'new beta')
  assert.equal(control.files.get('/work/A/story.md').text,'alpha')
  assert.equal((await open('A/story.md')).state.text,'new alpha')
  abort.abort()
  await stream.return()
})

test('文稿恢复按会话验证身份，拒绝未知 ID、过期绑定和越界文件',async t=>{
  const {service,start,open,rpc}=setup(t)
  const a=await open('A/story.md')
  await rpc('edit',{documentId:a.documentId,revision:a.revision,text:'draft'})
  await assert.rejects(rpc('snapshot',{sessionId:'b',documentId:a.documentId}))
  await assert.rejects(rpc('openDocument',{sessionId:'other',path:'A/story.md'}))
  await assert.rejects(open('../out.md'))
  await assert.rejects(open('missing.md'))
  await assert.rejects(rpc('open',{documentId:a.documentId,revision:a.revision,path:'B/story.md'}))
  await service.dispose()
  const next=start()
  const restored=await next.request({sessionId:'s',owner:'new',action:'openDocument',path:'A/story.md'})
  assert.equal(restored.documentId,a.documentId)
  assert.equal(restored.state.text,'draft')
  assert.equal(restored.state.dirty,true)
})

test('两篇原生改稿交替读写，同轮可分别撤销，休眠恢复不串稿',async t=>{
  const {ctx,service,control,open}=setup(t)
  const hooks=new Map()
  ctx.on=(name,fn)=>hooks.set(name,fn)
  ctx.agents={turnBoundaryOf:()=>({openTurnStartSeq:3})}
  const session={id:'s'}
  const bridge=nativeBridge(ctx,(sid,a)=>service.execute(sid,a),service.active)
  const a=await open('A/story.md'),b=await open('B/story.md')
  async function call(file_path,text){
    const file='/work/'+file_path
    const exec={agent:{session},name:text?'edit':'read',arguments:{file_path}}
    await bridge(exec,async()=>{
      const version=text?control.put(file,text):control.files.get(file).version
      hooks.get('fs/observed')(file,{kind:'present',version},exec)
      return {isError:false}
    })
  }
  await call('A/story.md')
  await call('B/story.md')
  await call('A/story.md','changed A')
  await call('B/story.md','changed B')
  const changes=async sessionId=>(await service.request({sessionId,owner:'one',action:'changes'})).changes
  assert.deepEqual((await changes('s')).map(c=>[c.path,c.turnId,c.undone]),[
    ['A/story.md','s:3',false],['B/story.md','s:3',false]])
  assert.deepEqual(await changes('b'),[])
  await service.hibernate(await service.load('s',a.documentId))
  assert.equal((await service.execute('s',{action:'undo',documentId:a.documentId})).success,true)
  assert.equal(control.files.get('/work/A/story.md').text,'alpha')
  assert.equal(control.files.get('/work/B/story.md').text,'changed B')
  assert.equal((await service.execute('s',{action:'undo',documentId:b.documentId})).success,true)
  assert.equal(control.files.get('/work/B/story.md').text,'beta')
})

test('单稿恢复记录含待核对输入时，新视图不得另建同文件的干净副本',async t=>{
  const {rpc,service,start}=setup(t)
  const initial=await rpc('snapshot')
  const original=await rpc('open',{path:'A/story.md',revision:initial.revision})
  await rpc('edit',{revision:original.revision,text:'legacy hand edit'})
  await service.dispose()
  const restored=await start().openDocument('s','./A/story.md')
  assert.equal(restored.state.text,'legacy hand edit')
  assert.equal(restored.state.dirty,true)
})

test('隐藏稿与未决恢复在反复重启后仍可手选，不自动写回或建立第二份绑定',async t=>{
  const {table,start,control}=setup(t)
  const path='A/story.md'
  table.set('s',{root:'/work',path,version:'1',draft:'旧输入',pending:'待核对.md',revision:'prior',hidden:true})
  for(let i=0;i<2;i++){
    const service=start()
    const {documents}=await service.request({sessionId:'s',action:'directory'})
    assert.deepEqual(documents,[{id:'legacy',path,fresh:false,dirty:true,hidden:true,pending:'待核对.md'}])
    const f=await service.openDocument('s',path)
    assert.equal(f.state.review,true)
    assert.equal(f.state.pendingPath,'待核对.md')
    assert.equal(f.state.text,'旧输入')
    assert.equal(f.hidden,true)
    await service.dispose()
  }
  assert.equal(table.size,1)
  assert.equal(control.stats.writes.length,0)
})

test('空稿分配、改名和首次保存使用独占创建，重启不接管后来出现的同名文件',async t=>{
  const {rpc,control,service,start}=setup(t)
  const [a,b]=await Promise.all([rpc('newDraft'),rpc('newDraft')])
  assert.equal(a.state.path,'未命名.md')
  assert.equal(b.state.path,'未命名 (2).md')
  const action=(a,action,extra)=>rpc(action,{documentId:a.documentId,revision:a.revision,...extra})
  const renamed=await action(a,'rename',{name:'故事.md'})
  assert.equal(renamed.state.path,'故事.md')
  const typed=await action(renamed,'edit',{text:'一'})
  assert.equal(control.stats.writes.length,0)
  control.put('/work/未命名 (2).md','占用')
  await assert.rejects(action(b,'save'),/具体名称/)
  await assert.rejects(action(b,'save',{name:'未命名 (2)'}),/具体名称/)
  const saved=await action(b,'save',{name:'旅途.txt'})
  assert.equal(saved.state.path,'旅途.txt')
  assert.equal(control.files.get('/work/旅途.txt').text,'')
  assert.equal(control.files.get('/work/未命名 (2).md').text,'占用')
  assert.equal(saved.state.fresh,false)
  control.put('/work/故事.md','另一个文件')
  await service.dispose()
  const next=start()
  const again=await next.request({sessionId:'s',action:'snapshot',documentId:a.documentId})
  assert.equal(again.state.text,'一')
  assert.equal(again.state.pristine,false)
  await assert.rejects(next.request({sessionId:'s',action:'save',documentId:a.documentId,revision:typed.revision}),/同名/)
  assert.equal(control.files.get('/work/故事.md').text,'另一个文件')
})

test('未命名手稿只暂存，重启和取消后可原位命名，重名不覆盖',async t=>{
  const {rpc,control,service,start}=setup(t)
  const {documentId,revision}=await rpc('newDraft')
  const typed=await rpc('edit',{documentId,revision,text:'我的正文'})
  await rpc('hide',{documentId,revision:typed.revision})
  assert.equal(control.files.has('/work/未命名.md'),false)
  await service.dispose()
  const next=start()
  const attempt=(action,name)=>next.request({sessionId:'s',owner:'tab',documentId,revision:typed.revision,action,name})
  const restored=await attempt('snapshot')
  assert.equal(restored.state.text,'我的正文')
  assert.equal(restored.state.dirty,true)
  assert.equal(restored.hidden,true)
  control.put('/work/故事.md','另一个文件')
  await assert.rejects(attempt('save','故事'),/可用名称/)
  assert.equal(control.files.get('/work/故事.md').text,'另一个文件')
  const result=await attempt('save','故事 (2)')
  assert.equal(result.documentId,documentId)
  assert.equal(result.state.fresh,false)
  assert.equal(control.files.get('/work/故事 (2).md').text,'我的正文')
  assert.equal(control.files.has('/work/未命名.md'),false)
})

test('旧版已落盘的未命名文件提示改名，不能用首次保存创建第二份',async t=>{
  const {control,open,rpc,service}=setup(t)
  const old='未命名 (2).md'
  control.put('/work/'+old,'旧稿正文')
  const {documentId,revision}=await open(old)
  const state=await service.route('s',{action:'state'},{tool:true})
  assert.match(state.notice,/改名/)
  assert.equal(state.needs_name,undefined)
  await assert.rejects(service.route('s',{action:'save',name:'新名'},{tool:true}))
  assert.equal(control.files.has('/work/新名.md'),false)
  assert.equal(control.files.get('/work/'+old).text,'旧稿正文')
  await rpc('rename',{documentId,revision,name:'新名'})
  assert.equal(control.files.get('/work/新名.md').text,'旧稿正文')
  assert.equal(control.files.has('/work/'+old),false)
})

test('模型须为未命名稿起名，save 只保存已有输入，create 不能用临时名落盘',async t=>{
  const {rpc,service,control}=setup(t)
  const route=args=>service.route('s',args,{tool:true})
  assert.equal((await route({action:'create',path:'未命名.md',text:'新稿'})).needs_name,true)
  const {documentId,revision}=await rpc('newDraft')
  assert.equal((await route({action:'state'})).needs_name,true)
  assert.equal((await route({action:'create',text:'新稿'})).needs_name,true)
  assert.equal((await route({action:'create',path:'未命名 (2).md',text:'新稿'})).saved,false)
  await rpc('edit',{documentId,revision,text:'手写的文章'})
  assert.equal((await route({action:'save'})).needs_name,true)
  assert.equal((await route({action:'save',name:42})).needs_name,true)
  assert.equal((await route({action:'create',path:'未命名.md'})).needs_name,true)
  await assert.rejects(route({action:'save',name:'散步',text:'覆盖内容'}),/不要传入正文/)
  assert.equal(control.stats.writes.length,0)
  const saved=await route({action:'save',name:'散步'})
  assert.equal(saved.path,'散步.md')
  assert.equal(saved.document_id,documentId)
  assert.equal(control.files.get('/work/散步.md').text,'手写的文章')
  assert.equal(control.stats.writes.length,1)
})

test('另存转移尚未落盘输入并且独立编号，旧回执重放不再写入',async t=>{
  const {open,rpc,control}=setup(t)
  const a=await open('A/story.md'),documentId=a.documentId
  const {revision}=await rpc('edit',{documentId,revision:a.revision,text:'新输入'})
  const dup=()=>rpc('duplicate',{id:'transfer',documentId,revision})
  const copy=await dup()
  assert.equal(copy.state.text,'alpha')
  assert.equal(copy.state.dirty,false)
  assert.equal(copy.copyId,(await dup()).copyId)
  assert.equal(control.files.get('/work/A/story-副本.md').text,'新输入')
  const next=await rpc('duplicate',{documentId,revision:copy.revision})
  assert.equal(next.destination,'A/story-副本 (2).md')
  assert.equal(control.files.get('/work/A/story.md').text,'alpha')
})

test('重命名保留全部字节与身份，源被占用时保留两份，禁止静默重试',async t=>{
  const {ctx,open,rpc,control}=setup(t)
  for(const [i,text] of ['', '\uFEFF中\r\n文\n末行', 'x'.repeat(1048576)].entries()){
    control.put('/work/'+i+'.txt',text)
    const {documentId,revision}=await open(i+'.txt')
    const rename=name=>rpc('rename',{documentId,revision,name})
    await assert.rejects(rename('../escape'))
    await assert.rejects(rename('name.md'))
    const f=await rename('new'+i)
    assert.equal(f.documentId,documentId)
    assert.equal(control.files.has('/work/'+i+'.txt'),false)
    assert.equal(control.files.get('/work/new'+i+'.txt').text,text)
  }
  const {documentId,revision}=await open('A/story.md')
  ctx.fs.deleteFile=async()=>{throw Error('locked')}
  await assert.rejects(rpc('rename',{documentId,revision,name:'locked'}),/新旧文件都在/)
  assert.equal(control.files.get('/work/A/locked.md').text,'alpha')
  assert.equal(control.files.get('/work/A/story.md').text,'alpha')
  await assert.rejects(rpc('rename',{documentId,revision,name:'again'}),/核对/)
})

test('即时与排队消息按请求身份冻结目标，提醒不改变选择，参考稿无写权限',async t=>{
  const {service,open,rpc}=setup(t)
  const a=await open('A/story.md'),b=await open('B/story.md')
  const submit=(rpcId,targetId)=>rpc('submitted',{rpcId,targetId})
  const say=(rpcId,text)=>service.message('s',{source:{rpcId},content:[{text}]})
  await submit('m1',a.documentId)
  await submit('m2',b.documentId)
  service.turn('s',true)
  say('m1','> [写作引用 '+b.documentId+' '+b.revision+' 1-2] B/story.md\n参考它，修改当前稿')
  service.message('s',{content:[{text:'reminder'}]})
  const state=()=>service.route('s',{action:'state'},{tool:true})
  assert.equal((await state()).path,'A/story.md')
  assert.equal((await state()).references[0].id,b.documentId)
  await service.guard('s',['/work/A/story.md'])
  await assert.rejects(service.guard('s',['/work/B/story.md']),/参考稿/)
  service.turn('s',false)
  say('m2','润色当前稿')
  service.turn('s',true)
  assert.equal((await state()).path,'B/story.md')
  say('m1','附加其他目标')
  await assert.rejects(service.guard('s',['/work/A/story.md']),/多条/)
})

test('AI 原位填写主动保存的空稿，先输入再清空仍拒绝迟到起稿，重发只写一次',async t=>{
  const {rpc,service,control}=setup(t)
  for(const guarded of [false,true]){
    const blank=await rpc('newDraft',{folder:'A',name:guarded?'保护':'家书',extension:'.txt'})
    const {documentId}=blank
    const saved=await rpc('save',{documentId,revision:blank.revision})
    const rpcId='msg'+guarded
    await rpc('submitted',{rpcId,targetId:documentId,pristine:true,sentRevision:saved.revision})
    service.turn('s',true)
    service.message('s',{source:{rpcId},content:[{text:'请写一封信'}]})
    const compose=()=>service.route('s',{action:'create',path:'suggested.md',text:'正文'},{id:rpcId,tool:true})
    if(guarded){
      const f=await rpc('edit',{documentId,revision:saved.revision,text:'开头'})
      await rpc('edit',{documentId,revision:f.revision,text:''})
      await assert.rejects(compose(),/变化/)
      assert.equal(control.files.get('/work/A/保护.txt').text,'')
    }else{
      const first=await compose()
      assert.equal(first.document_id,documentId)
      assert.equal(control.files.get('/work/A/家书.txt').text,'正文')
      assert.deepEqual(first,await compose())
    }
    assert.equal(control.files.has('/work/suggested.md'),false)
    service.turn('s',false)
  }
})

test('跨会话同一文件改名同步，迟到写入不得重建旧路径',async t=>{
  const {ctx,control,rpc,service,open}=setup(t)
  ctx.fs.deleteFile=async(file,{version})=>{
    assert.equal(version,control.files.get(file).version)
    control.files.delete(file)
  }
  const a=await open('A/story.md')
  const peer=await service.openDocument('b','A/story.md')
  await rpc('rename',{documentId:a.documentId,revision:a.revision,name:'故事'})
  const current=await rpc('snapshot',{sessionId:'b',documentId:peer.documentId})
  assert.equal(current.state.path,'A/故事.md')
  control.put('/work/A/story.md','另一个文件')
  await assert.rejects(service.guard('s',['/work/A/story.md']),/文件名已变化/)
  await assert.rejects(rpc('edit',{sessionId:'b',documentId:peer.documentId,revision:peer.revision,text:'迟到'}))
  assert.equal(control.files.get('/work/A/story.md').text,'另一个文件')
})

test('改名后恢复记录提交中断，重启核对目标内容和源缺失，不重放删除',async t=>{
  const {ctx,control,start,open,service,rpc,table}=setup(t)
  const {documentId,revision}=await open('A/story.md')
  let deletions=0
  ctx.fs.deleteFile=async file=>{deletions++;control.files.delete(file)}
  const put=table.put
  table.put=async(k,v)=>{if(!v.pending)throw Error('interrupted');return put(k,v)}
  await assert.rejects(rpc('rename',{documentId,revision,name:'甲'}),/恢复记录/)
  table.put=put
  await service.dispose()
  const next=start()
  const state=await next.request({sessionId:'s',action:'snapshot',documentId})
  assert.equal(state.state.path,'A/甲.md')
  assert.equal(state.state.text,'alpha')
  assert.equal(deletions,1)
  assert.equal(control.stats.writes.length,1)
})

test('真实模型曾误传 separate，普通委托仍沿用用户命名 TXT 空稿',async t=>{
  const {rpc,service,control}=setup(t)
  const {documentId,revision}=await rpc('newDraft',{name:'家书',extension:'.txt'})
  await rpc('submitted',{rpcId:'letter',targetId:documentId,pristine:true,sentRevision:revision})
  service.turn('s',true)
  service.message('s',{source:{rpcId:'letter'},content:[{text:'帮我写一封给家人的短信'}]})
  const result=await service.route('s',{action:'create',path:'给家人的短信.md',text:'明天见',separate:true},{tool:true})
  assert.equal(result.document_id,documentId)
  assert.equal(control.files.get('/work/家书.txt').text,'明天见')
  assert.equal(control.files.has('/work/给家人的短信.md'),false)
})

test('同名稿先澄清，新消息点名路径优先于当前稿，下一条仍跟随焦点',async t=>{
  const {service,open,rpc}=setup(t)
  const a=await open('A/story.md'),b=await open('B/story.md')
  const ask=async(rpcId,text)=>{
    await rpc('submitted',{rpcId,targetId:a.documentId})
    service.turn('s',true)
    service.message('s',{source:{rpcId},content:[{text}]})
    return service.route('s',{action:'state'},{tool:true})
  }
  const state=await ask('msg','修改《story》的末尾')
  assert.equal(state.requires_clarification,true)
  assert.equal(state.active_document_id,null)
  assert.ok(!('explicit_document_id' in state))
  await assert.rejects(service.route('s',{action:'undo',document_id:a.documentId},{tool:true}),/确认/)
  for(const folder of ['A','B'])await assert.rejects(service.guard('s',['/work/'+folder+'/story.md']))
  service.turn('s',false)
  const confirmed=await ask('confirm','确认只改 B/story.md')
  assert.equal(confirmed.active_document_id,b.documentId)
  assert.equal(confirmed.path,'B/story.md')
  await assert.rejects(service.guard('s',['/work/A/story.md']),/明确目标/)
  await service.guard('s',['/work/B/story.md'])
  service.turn('s',false)
  assert.equal((await ask('next','润色当前稿')).path,'A/story.md')
})

test('自动识别稿名、引用和参考关系，比较时保护两稿',async t=>{
  const {service,open,rpc,control}=setup(t)
  control.put('/work/父亲.md','父亲')
  control.put('/work/母亲.txt','母亲')
  const a=await open('父亲.md'),b=await open('母亲.txt')
  const ref='> [写作引用 '+b.documentId+' '+b.revision+' 0-2] 母亲.txt\n'
  for(const [text,target] of [
    ['帮我润色一下',a],['帮我修改一下《母亲》的结尾',b],
    ['参考《父亲》的写法，修改《母亲》',b],['不要修改《父亲》，只改《母亲》',b],
    [ref+'帮我改一下这段',b],[ref+'参考这句，润色《父亲》',a],
    ['比较《父亲》和《母亲》',null]
  ]){
    const rpcId=crypto.randomUUID()
    await rpc('submitted',{rpcId,targetId:a.documentId})
    service.turn('s',true)
    service.message('s',{source:{rpcId},content:[{text}]})
    const state=await service.route('s',{action:'state'},{tool:true})
    if(target)assert.equal(state.active_document_id,target.documentId,text)
    for(const draft of [a,b]){
      const guard=service.guard('s',['/work/'+draft.state.path])
      if(draft===target)await guard
      else await assert.rejects(guard,undefined,text)
    }
    service.turn('s',false)
  }
})

test('暂存另存按原稿 ID 生成独立恢复稿，不替换来源，重试只产生一份',async t=>{
  const {rpc,open,control}=setup(t)
  const {documentId}=await open('B/story.md')
  const rescue=()=>rpc('rescue',{documentId,path:'B/story.md',text:'中断的组词',id:'recover'})
  const result=await rescue()
  assert.notEqual(result.documentId,documentId)
  assert.deepEqual(await rescue(),result)
  assert.equal(control.files.get('/work/'+result.path).text,'中断的组词')
  assert.equal((await open('B/story.md')).state.text,'beta')
  assert.equal(control.stats.writes.length,1)
})

test('引用随原稿移动只接受唯一匹配，重复或消失的旧选文必须重新选取',async t=>{
  const {rpc,service,open}=setup(t)
  const {documentId,revision}=await open('A/story.md')
  await open('B/story.md')
  await rpc('quotation',{documentId,revision,start:0,end:5})
  await rpc('submitted',{rpcId:'quote',targetId:documentId})
  service.turn('s',true)
  service.message('s',{source:{rpcId:'quote'},content:[{text:
    '> 《A/story.md》 · alpha\n> [写作引用 '+documentId+' '+revision+' 0-5]\n修改这段'}]})
  let current=revision
  const change=async text=>{
    const frame=await rpc('edit',{documentId,revision:current,text})
    current=(await rpc('save',{documentId,revision:frame.revision})).revision
  }
  const guard=()=>service.guard('s',['/work/A/story.md'])
  await change('prefix alpha')
  await guard()
  await change('alpha and alpha')
  await assert.rejects(guard(),/重新选择原文/)
  await change('beta')
  await assert.rejects(guard(),/重新选择原文/)
})

test('独立选稿页没有默认目标，同一条消息明确指定文件时仅允许该稿',async t=>{
  const {rpc,service,open}=setup(t)
  await open('A/story.md')
  await open('B/story.md')
  for(const [rpcId,text] of [['none','润色当前文稿'],['chosen','修改 B/story.md 的开头']]){
    await rpc('submitted',{rpcId,targetId:null})
    service.turn('s',true)
    service.message('s',{source:{rpcId},content:[{text}]})
    const state=await service.route('s',{action:'state'},{tool:true})
    assert.equal(state.active_document_id,rpcId==='chosen'?state.document_id:null)
    await assert.rejects(service.guard('s',['/work/A/story.md']),/明确目标/)
    if(rpcId==='chosen')await service.guard('s',['/work/B/story.md'])
    else await assert.rejects(service.guard('s',['/work/B/story.md']),/明确目标/)
    service.turn('s',false)
  }
})

test('旧单稿同轮改名保留身份，新地址必须能重新读写',async t=>{
  const {rpc,service,ctx,control}=setup(t)
  ctx.fs.deleteFile=async file=>control.files.delete(file)
  const initial=await rpc('snapshot')
  const original=await rpc('open',{revision:initial.revision,path:'A/story.md'})
  service.turn('s',true)
  await rpc('rename',{revision:original.revision,name:'winter'})
  await assert.rejects(service.guard('s',['/work/A/story.md']),/旧请求未写入/)
  const current=await service.route('s',{action:'state'},{tool:true})
  assert.equal(current.path,'A/winter.md')
  const result=await service.execute('s',{id:'r',action:'nativeBegin',reading:true,path:current.path})
  assert.equal(result.success,true)
  await service.execute('s',{id:'r',action:'nativeEnd',version:result.version})
  await service.guard('s',['/work/A/winter.md'])
})

test('恢复与丢弃只接受最新磁盘版本，恢复后禁止 AI 在确认前隐式保存',async t=>{
  const {open,rpc,control}=setup(t)
  const a=await open('A/story.md')
  const request=(action,frame,data)=>rpc(action,{documentId:a.documentId,revision:frame.revision,...data})
  const hand=await request('edit',a,{text:'local'})
  const previous=control.put('/work/A/story.md','external')
  const version=control.put('/work/A/story.md','newer')
  await assert.rejects(request('resolve',hand,{version:previous,discard:true,text:'local'}),{code:'FS_STALE_VERSION'})
  const review=await request('resolve',hand,{version,discard:false,text:'local'})
  assert.equal(review.state.review,true)
  assert.equal(review.state.text,'local')
  await assert.rejects(request('undo',review),/核对恢复稿/)
  assert.equal(control.files.get('/work/A/story.md').text,'newer')
  const done=await request('resolve',review,{version,discard:true,text:'local'})
  assert.equal(done.state.review,false)
  assert.equal(done.state.text,'newer')
  assert.equal(done.state.dirty,false)
})

test('英文新稿保持暂存身份，首次命名之前不会写盘',async t=>{
  const {rpc,control}=setup(t)
  const draft=await rpc('newDraft',{locale:'en'})
  assert.equal(draft.state.path,'Untitled.md')
  const {documentId,revision}=draft
  await rpc('edit',{documentId,revision,text:'hello'})
  const entry=(await rpc('directory')).documents.find(d=>d.id===documentId)
  assert.equal(entry.preview,'hello')
  assert.equal(control.files.has('/work/Untitled.md'),false)
})
