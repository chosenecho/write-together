import test from 'node:test'
import {createRequire} from 'node:module'
import assert from 'node:assert/strict'
import './tests/helpers/host-modules.mjs'
import {settingsController,SETTINGS_NS} from './settings.mjs'
const {default:Writing}=await import('./index.mjs')
const {updateVolatile}=createRequire(import.meta.resolve('@deepseek-ai/schemastery'))('@deepseek-ai/cosmokit')

test('W17 宿主配置默认轻度，只接受三档',()=>{
  assert.equal(Writing.Config({}).polishTier.get(),'light')
  for(const tier of ['light','medium','heavy'])
    assert.equal(Writing.Config({polishTier:tier}).polishTier.get(),tier)
  for(const tier of ['', 'normal', 1, true, ['light']])
    assert.throws(()=>Writing.Config({polishTier:tier}))
})

test('W17 同一写作服务每次组装提示都使用最新已保存档位',async()=>{
  const config=Writing.Config({}), sections=[], fiber={}, configured=[]
  const ctx={
    fiber,storageDomain:{open:async()=>({table:()=>new Map()})},
    effect:setup=>setup(),on(){},tools:{register(){}},
    systemPrompt:{section:s=>sections.push(s),context(){}},
    inject(deps,setup){
      assert.deepEqual(deps,['settings'])
      setup({effect:this.effect,settings:{configure(options,owner){
        assert.equal(owner,fiber);configured.push(options)
      }}})
    },
  }
  const service=new Writing(ctx,config)
  await service[Symbol.for('service-init')]()
  assert.deepEqual(configured,[{auto:false}])
  const registered=sections.filter(s=>s.name==='dsh-writing-polish')
  assert.equal(registered.length,1)
  const [section]=registered
  assert.equal(section.order,621)
  assert.equal(typeof section.text,'function')
  // Substitute only the settings transport and the loader's save notification.
  let revision=0, writable=false
  const current=()=>row(config.polishTier.get(),revision)
  const settings=settingsController({
    describe:async()=>({ok:true,value:{writable:true,namespaces:[current()]}}),
    async update(ns,patch,expected){
      if(ns!=='ka-writing'||expected!==revision||!writable)return {ok:false,error:{code:'settings/rejected'}}
      updateVolatile(config.polishTier,Writing.Config(patch).polishTier)
      revision++
      return {ok:true,value:current()}
    },
  })
  const session={id:'same'}
  const request=()=>section.text({session})
  const initial=request()
  assert.match(initial,/Polish level: light.*Fix typos.*Do not reorder paragraphs/)
  let saved=await settings.refresh()
  assert.equal((await settings.save('heavy',saved.revision)).state,'save-error')
  assert.equal(request(),initial)
  writable=true
  for(const [tier,rule] of [['medium',/revise sentence by sentence.*Do not rewrite whole paragraphs/],
    ['heavy',/rewrite whole paragraphs, split or merge paragraphs.*person, tense and genre.*Do not invent/],
    ['light',/Leave sound wording/]]){
    saved=await settings.save(tier,saved.revision)
    assert.equal(saved.state,'ready')
    assert.equal(saved.tier,tier)
    const text=request()
    assert.deepEqual(text.match(/Polish level: \w+/g),['Polish level: '+tier])
    assert.match(text,rule)
    assert.match(text,/Only when polishing existing manuscript prose.*requested scope.*Markdown formatting.*ask for confirmation.*manual-edit, save and undo/)
  }
  assert.equal(request(),initial)
  settings.dispose()
})

const deferred = () => { let resolve, reject; const promise = new Promise((a,b)=>{resolve=a;reject=b}); return {promise,resolve,reject} }
const row = (tier='light',revision=0) => ({ns:SETTINGS_NS,value:{polishTier:tier},revision})

test('W17 settings controller requires revision, preserves unchanged state on rejection, and retries on conflict', async () => {
  let revision=0,tier='light',writes=[],conflict=null,fail=false,dead=false
  const remote={
    async describe(){
      if(dead)throw new Error('settings service unavailable')
      return {ok:true,value:{writable:true,namespaces:[{ns:'other',value:{polishTier:'bogus'},revision:12},row(tier,revision)]}}
    },
    async update(ns,patch,rev){
      writes.push([ns,patch,rev])
      if(fail)throw new Error('write refused')
      if(conflict || rev!==revision){
        conflict=null;revision++;tier='heavy';const err=new Error('stale');err.code='settings/conflict';throw err
      }
      assert.equal(ns,SETTINGS_NS);assert.deepEqual(patch,{polishTier:'medium'})
      revision++;tier=patch.polishTier
      return {ok:true,value:row(tier,revision)}
    },
  }
  const c=settingsController(remote)
  let r=await c.refresh()
  assert.deepEqual({state:r.state,tier:r.tier,revision:r.revision,writable:r.writable},{state:'ready',tier:'light',revision:0,writable:true})
  fail=true
  r=await c.save('medium',r.revision)
  assert.deepEqual({state:r.state,tier:r.tier,revision:r.revision},{state:'save-error',tier:'light',revision:0})
  assert.equal(r.conflict,false)
  assert.equal(typeof r.error.message,'string')
  fail=false; conflict=true
  r=await c.save('medium',r.revision)
  assert.deepEqual({state:r.state,tier:r.tier,revision:r.revision,conflict:r.conflict},{state:'save-error',tier:'light',revision:0,conflict:true})
  r=await c.refresh()
  assert.deepEqual({tier:r.tier,revision:r.revision},{tier:'heavy',revision:1})
  r=await c.save('medium',r.revision)
  assert.deepEqual({state:r.state,tier:r.tier,revision:r.revision},{state:'ready',tier:'medium',revision:2})
  assert.deepEqual(writes.map(x=>x[2]),[0,0,1])
  dead=true
  r=await c.refresh()
  assert.deepEqual({state:r.state,tier:r.tier,writable:r.writable,revision:r.revision},{state:'read-error',tier:null,writable:false,revision:null})
})

test('W17 saves are serialized and disposed controllers cannot write', async () => {
  let writes=0
  const remote={
    describe:async()=>({ok:true,value:{writable:true,namespaces:[row('light',0)]}}),
    update:async(ns,patch,rev)=>{
      writes++;assert.equal(ns,SETTINGS_NS);assert.equal(rev,0);assert.deepEqual(patch,{polishTier:'medium'})
      return {ok:true,value:row('medium',1)}
    },
  }
  const c=settingsController(remote)
  assert.equal((await c.refresh()).tier,'light')
  assert.equal((await c.refresh()).tier,'light')
  assert.equal((await c.save('medium',0)).tier,'medium')
  assert.equal(c.state.tier,'medium');assert.equal(writes,1)
  const gated=settingsController(remote)
  assert.equal((await gated.refresh()).tier,'light')
  gated.dispose()
  assert.equal((await gated.save('heavy',1)).stale,true)
  assert.equal(writes,1)
})
test('W17 RemoteResult envelope: failures and invalid values retain confirmed selection', async () => {
  let view=row('heavy',8), writes=0
  const remote={
    describe:async()=>({ok:false,error:{code:'gateway/carrier-lost',message:'offline'}}),
    update:async()=>{writes++;return {ok:false,error:{code:'settings/readonly',message:'read-only'}}},
  }
  const c=settingsController(remote)
  assert.equal((await c.refresh()).state,'read-error')
  assert.equal(writes,0)
  remote.describe=async()=>({ok:true,value:{writable:true,namespaces:[view]}})
  assert.equal((await c.refresh()).tier,'heavy')
  const failed=await c.save('medium',8)
  assert.equal(failed.tier,'heavy');assert.equal(failed.conflict,false);assert.equal(failed.error.code,'settings/readonly')
  assert.equal(c.state.tier,'heavy');assert.equal(c.state.revision,8);assert.equal(writes,1)
  view=row('light',9);remote.update=async()=>({ok:false,error:{code:'settings/conflict',message:'revision'}})
  assert.equal((await c.save('medium',8)).conflict,true)
  assert.equal((await c.refresh()).tier,'light')
  remote.update=async()=>({ok:true,value:row('dark',12)})
  assert.equal((await c.save('medium',9)).state,'save-error')
  assert.equal(c.state.tier,'light')
  // Contract drift: an unwrapped successful-looking view is not a valid RemoteResult.
  remote.describe=async()=>({writable:true,namespaces:[view]})

  assert.equal((await c.refresh()).state,'read-error')
})

test('W17 required remote:settings registration uses the outer slots, without changing writer injection', async () => {
  const {createClient}=await import('./client.js')
  const registered=[], releases=[]
  const pure=createClient(()=>({}),undefined,{addEventListener(){},removeEventListener(){}},undefined)
  assert.ok(pure.inject.includes('remote:settings'))
  const remote={settings:{describe:()=>({ok:true,value:{writable:true,namespaces:[row('light',0)]}}),update:()=>({ok:true,value:row('medium',1)})},$on(key,listener){registered.push(key);return ()=>{} }}
  const ctx={inject(deps,fn){if(deps.includes('remote:settings'))fn(ctx)},effect(fn){const result=fn();if(typeof result==='function')releases.push(result);return result},on(){},
    slots:{inject:(name,fn)=>fn(),register(meta,component){registered.push({name:meta.name,key:meta.key,component});return ()=>releases.push(meta.key)}},
    sidebarRightTabs:{register(){return ()=>{}}},sidebarRight:{registerCloseHandler(){return ()=>{}}},remote,
  }
  pure.apply(ctx)
  const entry=registered.find(item=>typeof item==='object')
  assert.equal(entry.name,'plugins.bundle.config')
  assert.equal(entry.key,'dsh-writing-together')
  assert.ok(!registered.some(item=>item.name==='settings.section'))
  assert.equal(typeof entry.component,'function')
  assert.equal(registered.some(item=>item==='channel'),false)
  for(const release of releases){if(typeof release==='function'){const ended=release();if(ended?.then)await ended}}
})

const view = (tier, revision) => ({ok:true,value:{writable:true,namespaces:[row(tier,revision)]}})

test('W17 overlapping reads commit only the newest issued request, in either response order', async () => {
  const latestFirst = () => {
    let calls = 0
    const gates = [deferred(), deferred()]
    const c = settingsController({describe: () => gates[calls++].promise, update: async () => assert.fail('no write')})
    return {c, gates}
  }
  // Newest resolves first; the older reply arrives late and must be ignored.
  {
    const {c, gates} = latestFirst()
    const older = c.refresh(), newer = c.refresh()
    gates[1].resolve(view('heavy', 7))
    assert.equal((await newer).tier, 'heavy')
    gates[0].resolve(view('light', 7))
    assert.equal((await older).stale, true)
    assert.equal(c.state.tier, 'heavy')
  }
  // Oldest resolves first; it is already superseded and must not publish.
  {
    const {c, gates} = latestFirst()
    const older = c.refresh(), newer = c.refresh()
    gates[0].resolve(view('light', 2))
    assert.equal((await older).stale, true)
    assert.equal(c.state, null)
    gates[1].resolve(view('heavy', 3))
    assert.equal((await newer).tier, 'heavy')
    assert.equal(c.state.revision, 3)
  }
})

test('W17 a read started before a save cannot overwrite the confirmed saved value', async () => {
  const readGate = deferred(), updateGate = deferred()
  let describes = 0, updates = 0
  const c = settingsController({
    describe: () => ++describes === 1 ? Promise.resolve(view('light', 0)) : readGate.promise,
    update: (...args) => { updates++; assert.deepEqual(args, [SETTINGS_NS, {polishTier:'medium'}, 0]); return updateGate.promise },
  })
  assert.equal((await c.refresh()).revision, 0)
  const staleRead = c.refresh()
  const saving = c.save('medium', 0)
  updateGate.resolve({ok:true,value:row('medium', 1)})
  assert.equal((await saving).tier, 'medium')
  readGate.resolve(view('light', 0))
  assert.equal((await staleRead).stale, true)
  assert.equal(c.state.tier, 'medium')
  assert.equal(c.state.revision, 1)
  assert.equal(updates, 1)
})

test('W17 disposing during an in-flight read or save makes the reply stale and blocks later requests', async () => {
  {
    const gate = deferred()
    let describes = 0
    const c = settingsController({describe: () => { describes++; return gate.promise }, update: async () => assert.fail('no write')})
    const pending = c.refresh()
    c.dispose()
    gate.resolve(view('heavy', 4))
    assert.equal((await pending).stale, true)
    assert.equal(c.isLive(), false)
    assert.equal(c.state, null)
    assert.equal((await c.refresh()).stale, true)
    assert.equal(describes, 1)
    assert.equal((await c.save('medium', 4)).stale, true)
  }
  {
    const gate = deferred()
    let updates = 0
    const c = settingsController({
      describe: async () => view('light', 0),
      update: () => { updates++; return gate.promise },
    })
    await c.refresh()
    const pending = c.save('medium', 0)
    c.dispose()
    gate.resolve({ok:true,value:row('medium', 1)})
    assert.equal((await pending).stale, true)
    assert.equal(c.isLive(), false)
    assert.equal(c.state, null)
    assert.equal((await c.save('medium', 1)).stale, true)
    assert.equal((await c.refresh()).stale, true)
    assert.equal(updates, 1)
  }
  // A disposed controller never sends another read even when no operation is in flight.
  {
    let describes = 0
    const c = settingsController({describe: async () => { describes++; return view('light', 0) }})
    c.dispose()
    assert.equal((await c.refresh()).stale, true)
    assert.equal(describes, 0)
  }
})

test('W17 a failed save keeps the last confirmed view; a later retry with a fresh revision succeeds', async () => {
  let revision = 0, tier = 'light', fail = true, writes = []
  const c = settingsController({
    describe: async () => view(tier, revision),
    update: async (ns, patch, expected) => {
      writes.push(expected)
      if (fail) return {ok:false, error:{code:'gateway/failed', message:'refused'}}
      revision++; tier = patch.polishTier
      return {ok:true, value:row(tier, revision)}
    },
  })
  await c.refresh()
  const failed = await c.save('medium', 0)
  assert.equal(failed.state, 'save-error')
  assert.equal(failed.tier, 'light')
  assert.equal(c.state.tier, 'light')
  // External update changes the revision before the retry.
  tier = 'heavy'; revision = 1
  assert.equal((await c.refresh()).tier, 'heavy')
  fail = false
  const retried = await c.save('medium', 1)
  assert.equal(retried.tier, 'medium')
  assert.deepEqual(writes, [0, 1])
})
