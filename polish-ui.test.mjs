// W17 settings page behavior through the real client component and settings controller.
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {dictionary} from './ui.mjs'
import {renderPolishPage} from './tests/helpers/polish-ui.mjs'

const NS='ka-writing'
const row=(tier='light',revision=0)=>({ns:NS,value:{polishTier:tier},revision})
const ready=(tier='light',revision=0,writable=true)=>({ok:true,value:{writable,namespaces:[row(tier,revision)]}})
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return{promise,resolve,reject}}

test('W17 设置页读取默认轻度，渲染三档单选与可访问名称', async t=>{
  const h=await renderPolishPage(t,{describe:async()=>ready('light',0)})
  assert.equal(h.state,'ready')
  assert.deepEqual(h.radios.map(item=>item.tier),['light','medium','heavy'])
  assert.deepEqual(h.tier,['light'])
  for(const item of h.radios){
    assert.match(item.props['aria-label'],/—/)
    assert.ok(dictionary.zh.polishTier && item.props.title)
  }
  assert.equal(h.section.props['aria-labelledby'],'ka-writing-settings-title')
  assert.equal(h.nodes.find(node=>node.type==='legend').children[0],dictionary.zh.polishTier)
})

test('W17 选择档位立即保存，保存前保持旧选中，响应后切换为已保存档位', async t=>{
  const writes=[]
  let tier='light',revision=0
  const h=await renderPolishPage(t,{
    describe:async()=>ready(tier,revision),
    update:async(_host,ns,patch,rev)=>{
      writes.push([ns,patch,rev])
      tier=patch.polishTier;revision++
      return {ok:true,value:row(tier,revision)}
    },
  })
  h.radios.find(item=>item.tier==='medium').props.onClick()
  await h.flush()
  assert.deepEqual(writes,[[NS,{polishTier:'medium'},0]])
  assert.deepEqual(h.tier,['medium'])
  assert.equal(h.state,'ready')
  assert.equal(h.notice,'')
})

test('W17 方向键在三档间移动并保存当前档位，不触发越界写入', async t=>{
  const writes=[]
  let tier='light',revision=0
  const h=await renderPolishPage(t,{
    describe:async()=>ready(tier,revision),
    update:async(_host,ns,patch,rev)=>{
      writes.push(patch.polishTier)
      tier=patch.polishTier;revision++
      return {ok:true,value:row(tier,revision)}
    },
  })
  h.radios.find(item=>item.tier==='light').dispatch('ArrowRight')
  await h.flush()
  assert.deepEqual(writes,['medium'])
  assert.deepEqual(h.tier,['medium'])
  h.radios.find(item=>item.tier==='medium').dispatch('ArrowLeft')
  await h.flush()
  assert.deepEqual(writes,['medium','light'])
  assert.deepEqual(h.tier,['light'])
})

test('W17 保存失败保留旧选中并提示，重试成功后生效', async t=>{
  const writes=[]
  let tier='light',revision=0,fail=true
  const h=await renderPolishPage(t,{
    describe:async()=>ready(tier,revision),
    update:async(_host,ns,patch,rev)=>{
      writes.push(patch.polishTier)
      if(fail)return {ok:false,error:{code:'gateway/failed',message:'write refused'}}
      tier=patch.polishTier;revision++
      return {ok:true,value:row(tier,revision)}
    },
  })
  h.radios.find(item=>item.tier==='medium').props.onClick()
  await h.flush()
  assert.equal(h.state,'save-error')
  assert.deepEqual(h.tier,['light'])
  assert.equal(h.notice,dictionary.zh.polishSaveError)
  assert.ok(h.retry)
  fail=false
  h.retry()
  await h.flush()
  assert.equal(h.state,'ready')
  assert.deepEqual(h.tier,['medium'])
  assert.deepEqual(writes,['medium','medium'])
})

test('W17 版本冲突不覆盖别处修改，重读后呈现最新档位并提示', async t=>{
  let tier='light',revision=0,conflict=true,writes=0,reads=0
  const h=await renderPolishPage(t,{
    describe:async()=>{reads++;return ready(tier,revision)},
    update:async()=>{
      writes++
      if(conflict){
        conflict=false;tier='heavy';revision=1
        return {ok:false,error:{code:'settings/conflict',message:'stale revision'}}
      }
      return {ok:true,value:row('medium',revision+1)}
    },
  })
  const readsBefore=reads
  h.radios.find(item=>item.tier==='medium').props.onClick()
  await h.flush()
  assert.equal(writes,1)
  assert.equal(reads,readsBefore+1)
  assert.deepEqual(h.tier,['heavy'])
  assert.equal(h.state,'ready')
  assert.equal(h.notice,dictionary.zh.polishConflict)
  assert.match(h.notice,/别处/)
  assert.notEqual(h.notice,dictionary.zh.polishUpdated)
})

test('W17 外部更新事件刷新当前档位并提示已更新', async t=>{
  let tier='light',revision=0
  const h=await renderPolishPage(t,{
    describe:async()=>ready(tier,revision),
    update:async()=>assert.fail('no write expected'),
  })
  assert.equal(h.event?.ns,'settings/document-updated')
  tier='heavy';revision=4
  await h.event.listener(NS,4)
  await h.flush()
  assert.deepEqual(h.tier,['heavy'])
  assert.equal(h.notice,dictionary.zh.polishUpdated)
  assert.equal(h.alert,undefined,'正常更新不应呈现为错误')
  assert.ok(h.statusText.includes(dictionary.zh.polishUpdated))
})

test('W17 读取失败禁用三档并提供重试，恢复后回到就绪；不可写时只读', async t=>{
  let broken=true
  const raw='gateway/carrier-lost: socket closed at 127.0.0.1'
  const h=await renderPolishPage(t,{
    describe:async()=>broken?{ok:false,error:{code:'gateway/carrier-lost',message:raw}}:ready('light',0),
    update:async()=>assert.fail('no write expected'),
  })
  assert.equal(h.state,'read-error')
  assert.equal(h.notice,dictionary.zh.polishReadUnavailable)
  assert.ok(!h.notice.includes(raw)&&!h.notice.includes('carrier-lost'))
  assert.deepEqual(h.tier,[])
  assert.ok(h.radios.every(item=>item.disabled))
  assert.ok(h.retry)
  broken=false
  h.retry()
  await h.flush()
  assert.equal(h.state,'ready')
  assert.deepEqual(h.tier,['light'])

  const readonly=await renderPolishPage(t,{describe:async()=>ready('light',0,false)})
  assert.equal(readonly.state,'ready')
  assert.ok(readonly.radios.every(item=>item.disabled))
  assert.equal(readonly.statusText.trim(),dictionary.zh.polishReadOnly)
})

test('W17 保存失败后可直接改选重度，重试沿用新目标', async t=>{
  const writes=[]
  let tier='light',revision=0,fail=true
  const h=await renderPolishPage(t,{
    describe:async()=>ready(tier,revision),
    update:async(host,ns,patch,rev)=>{
      writes.push([patch.polishTier,rev])
      if(fail){
        await host.event.listener(NS,rev)
        return {ok:false,error:{code:'gateway/failed',message:'write refused'}}
      }
      tier=patch.polishTier;revision++
      return {ok:true,value:row(tier,revision)}
    },
  })
  h.radios.find(item=>item.tier==='medium').props.onClick()
  await h.flush()
  assert.equal(h.state,'save-error')
  assert.deepEqual(h.tier,['light'])
  assert.equal(h.notice,dictionary.zh.polishSaveError)
  assert.ok(!h.notice.includes('write refused'))
  assert.ok(h.alert,'保存失败必须有错误提示')
  // 失败后不先点重试，直接改选重度。
  h.radios.find(item=>item.tier==='heavy').props.onClick()
  await h.flush()
  assert.deepEqual(writes,[['medium',0],['heavy',0]])
  await h.event.listener(NS,0)
  await h.flush()
  assert.equal(h.state,'save-error')
  assert.deepEqual(h.tier,['light'])
  fail=false
  h.retry()
  await h.flush()
  assert.deepEqual(writes,[['medium',0],['heavy',0],['heavy',0]])
  assert.equal(h.state,'ready')
  assert.deepEqual(h.tier,['heavy'])
  assert.equal(h.notice,'')
})

test('W17 初载和外部更新不抢焦点，保存异步只在焦点仍属本组时恢复', async t=>{
  let tier='light',revision=0
  const h=await renderPolishPage(t,{
    describe:async()=>ready(tier,revision),
    update:async(_host,ns,patch)=>{tier=patch.polishTier;revision++;return {ok:true,value:row(tier,revision)}},
  })
  assert.equal(h.focus.length,0,'initial load does not focus')
  assert.equal(h.document.activeElement,null)
  assert.equal(h.radios.find(item=>item.tier==='light').props.tabIndex,0)
  assert.ok(h.radios.filter(item=>item.tier!=='light').every(item=>item.props.tabIndex===-1))
  const outside={tagName:'INPUT'}
  h.document.activeElement=outside
  tier='heavy';revision=4
  await h.event.listener(NS,4)
  await h.flush()
  assert.deepEqual(h.tier,['heavy'])
  assert.equal(h.focus.length,0,'external update does not steal focus')
  assert.equal(h.document.activeElement,outside)
  // 用户点选后保存中失焦（禁用会把焦点移出），完成后回到已选档位。
  h.document.activeElement=null
  h.radios.find(item=>item.tier==='medium').props.onClick()
  await h.flush()
  assert.equal(h.state,'ready')
  assert.deepEqual(h.tier,['medium'])
  assert.deepEqual(h.focus,['medium'])
  assert.equal(h.document.activeElement,h.radios.find(item=>item.tier==='medium'))
  // 方向键继续可用。
  h.radios.find(item=>item.tier==='medium').dispatch('ArrowRight')
  await h.flush()
  assert.deepEqual(h.tier,['heavy'])
  assert.deepEqual(h.focus,['heavy'])
})

test('W17 保存期间用户移走焦点后，异步保存完成不抢回', async t=>{
  const gate=deferred()
  let tier='light',revision=0
  const h=await renderPolishPage(t,{
    describe:async()=>ready(tier,revision),
    update:async(_host,ns,patch)=>{
      await gate.promise
      tier=patch.polishTier;revision++
      return {ok:true,value:row(tier,revision)}
    },
  })
  h.radios.find(item=>item.tier==='medium').props.onClick()
  await h.flush()
  assert.equal(h.state,'saving')
  const elsewhere={tagName:'TEXTAREA',id:'draft'}
  h.document.activeElement=elsewhere
  gate.resolve()
  await h.flush()
  assert.equal(h.state,'ready')
  assert.deepEqual(h.tier,['medium'])
  assert.equal(h.focus.length,0,'async save does not steal focus from elsewhere')
  assert.equal(h.document.activeElement,elsewhere)
})

test('W17 保存失败恢复焦点到已确认选项，方向键仍可继续改选', async t=>{
  let fail=true,writes=0
  const h=await renderPolishPage(t,{
    describe:async()=>ready('light',0),
    update:async(_host,ns,patch)=>{
      writes++
      return fail?{ok:false,error:{code:'gateway/failed',message:'write refused'}}:{ok:true,value:row(patch.polishTier,1)}
    },
  })
  h.radios.find(item=>item.tier==='medium').props.onClick()
  await h.flush()
  assert.equal(h.state,'save-error')
  assert.deepEqual(h.tier,['light'])
  assert.deepEqual(h.focus,['light'])
  assert.equal(h.document.activeElement,h.radios.find(item=>item.tier==='light'))
  fail=false
  h.radios.find(item=>item.tier==='light').dispatch('ArrowLeft')
  await h.flush()
  assert.equal(writes,2)
  assert.equal(h.state,'ready')
  assert.deepEqual(h.tier,['heavy'])
  assert.deepEqual(h.focus,['heavy'])
})

test('W17 读取错误按原因本地化且不显示原始错误；缺省字段按轻度', async t=>{
  const raw='EACCES: secret /home/profile/config.yml'
  const broken=await renderPolishPage(t,{
    describe:async()=>{throw new Error(raw)},
    update:async()=>assert.fail('no write expected'),
  })
  assert.equal(broken.state,'read-error')
  assert.equal(broken.notice,dictionary.zh.polishReadUnavailable)
  assert.ok(!broken.notice.includes(raw)&&!broken.notice.includes('EACCES'))
  assert.deepEqual(broken.tier,[])

  const english=await renderPolishPage(t,{lang:'en',describe:async()=>{throw new Error(raw)},update:async()=>assert.fail('no write expected')})
  assert.equal(english.notice,dictionary.en.polishReadUnavailable)
  assert.ok(!english.notice.includes(raw))

  const missing=await renderPolishPage(t,{
    describe:async()=>({ok:true,value:{writable:true,namespaces:[{ns:'other',value:{polishTier:'heavy'},revision:1}]}}),
    update:async()=>assert.fail('no write expected'),
  })
  assert.equal(missing.state,'read-error')
  assert.equal(missing.notice,dictionary.zh.polishReadUnavailable)
  assert.deepEqual(missing.tier,[])

  const invalid=await renderPolishPage(t,{
    describe:async()=>({ok:true,value:{writable:true,namespaces:[{ns:NS,value:{polishTier:'bogus'},revision:2}]}}),
    update:async()=>assert.fail('no write expected'),
  })
  assert.equal(invalid.state,'read-error')
  assert.equal(invalid.notice,dictionary.zh.polishReadInvalid)
  assert.ok(!invalid.notice.includes('bogus'))
  assert.deepEqual(invalid.tier,[])

  for(const value of [{},{polishTier:undefined},undefined]){
    const h=await renderPolishPage(t,{
      describe:async()=>({ok:true,value:{writable:true,namespaces:[{ns:NS,value,revision:3}]}}),
      update:async()=>assert.fail('no write expected'),
    })
    assert.equal(h.state,'ready')
    assert.deepEqual(h.tier,['light'])
    assert.equal(h.meta.key,'dsh-writing-together')
  }
})

test('W17 保存中显示待写入档位并禁用三档，响应后恢复可操作', async t=>{
  const gate=deferred()
  let tier='light',revision=0
  const h=await renderPolishPage(t,{
    describe:async()=>ready(tier,revision),
    update:async(_host,ns,patch,rev)=>{
      await gate.promise
      tier=patch.polishTier;revision++
      return {ok:true,value:row(tier,revision)}
    },
  })
  h.radios.find(item=>item.tier==='medium').props.onClick()
  await h.flush()
  assert.equal(h.state,'saving')
  assert.deepEqual(h.tier,['medium'])
  assert.ok(h.radios.every(item=>item.disabled))
  assert.ok(h.statusText.includes(dictionary.zh.polishSaving))
  gate.resolve()
  await h.flush()
  assert.equal(h.state,'ready')
  assert.deepEqual(h.tier,['medium'])
  assert.ok(h.radios.every(item=>!item.disabled))
})

test('W17 外部更新后旧页面触发的保存返回 stale 时不卡在保存中，也不发起更新', async t=>{
  let tier='light',revision=0,writes=0
  const h=await renderPolishPage(t,{
    describe:async()=>ready(tier,revision),
    update:async()=>{writes++;return {ok:true,value:row('medium',revision+1)}},
  })
  tier='heavy';revision=1
  await h.event.listener(NS,1)
  // 这一帧尚未绘制，点击仍带着旧页面的 revision 0。
  h.radios.find(item=>item.tier==='medium').props.onClick()
  await h.flush()
  assert.equal(writes,0)
  assert.equal(h.state,'ready')
  assert.deepEqual(h.tier,['heavy'])
  assert.ok(h.radios.every(item=>!item.disabled))
})

test('W17 保存期间到达的外部更新事件不丢失，保存结束后补读宿主最新值', async t=>{
  const gate=deferred()
  let tier='light',revision=0,describes=0,writes=0
  const h=await renderPolishPage(t,{
    describe:async()=>{describes++;return ready(tier,revision)},
    update:async(_host,ns,patch,expected)=>{
      writes++
      await gate.promise
      // 本次保存已按 revision 0 提交为 medium/1；随后别处改成了 heavy/2。
      return {ok:true,value:row('medium',1)}
    },
  })
  assert.equal(describes,1)
  h.radios.find(item=>item.tier==='medium').props.onClick()
  await h.flush()
  assert.equal(h.state,'saving')
  tier='heavy';revision=2
  await h.event.listener(NS,2)
  gate.resolve()
  await h.flush()
  assert.equal(writes,1)
  assert.equal(describes,2)
  assert.equal(h.state,'ready')
  assert.deepEqual(h.tier,['heavy'])
  assert.equal(h.notice,dictionary.zh.polishUpdated)
})

test('W17 八种界面语言的档位名称、说明与设置导航名均有文本，选中状态一致', async t=>{
  const locale=lang=>JSON.parse(readFileSync(new URL(`./locale/${lang}.json`,import.meta.url),'utf8'))
  for(const lang of Object.keys(dictionary)){
    const h=await renderPolishPage(t,{lang,describe:async()=>ready('light',0)})
    assert.equal(h.state,'ready',lang)
    assert.deepEqual(h.tier,['light'],lang)
    assert.equal(h.nodes.find(node=>node.type==='legend').children[0],dictionary[lang].polishTier,lang)
    assert.ok(locale(lang).meta.title,lang)
    assert.equal(h.meta.locale,'writingTogether',lang)
    assert.notEqual(locale(lang).meta.title,dictionary[lang].polishTier,lang)
    for(const key of ['polishReadUnavailable','polishReadInvalid','polishConflict'])assert.ok(dictionary[lang][key],lang)
    for(const item of h.radios){
      assert.ok(item.props['aria-label'].startsWith(dictionary[lang][item.tier==='light'?'polishLight':item.tier==='medium'?'polishMedium':'polishHeavy']),lang)
      assert.ok(item.props.title,lang)
    }
  }
})
