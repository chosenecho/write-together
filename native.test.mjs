// L1 单元测试：Harness 原生文件工具与当前稿的桥接（W06）。
// 原生工具的参数、权限与结果始终由宿主决定；这里只验证桥接的接管、保存、版本核对与释放。
import test from 'node:test'
import assert from 'node:assert/strict'
import {posix} from 'node:path'
import {localScope} from './tests/helpers/workspace.mjs'
import {nativeBridge} from './native.mjs'
import {createWorkspace} from './tests/helpers/client-harness.mjs'

const baseCtx = {
  workingDirectory: {ensure: async () => '/work'},
  workspaceFiles: {scopeOf: async id => localScope(id)},
  fs: {
    resolve: async (path, {cwd} = {}) => posix.resolve(cwd ?? '/work', path),
    contains: (parent, child) => child.startsWith(parent + '/'),
    processPath: path => path,
  },
}
const defaultSession = {id: 's'}
const call = (name = 'edit', args = {}, session = defaultSession) => ({
  name, arguments: args,
  agent: {session}, signal: new AbortController().signal,
})
const edit = (file_path = '稿.md', extra = {}) => call('edit', {file_path, ...extra})
const read = (file_path = '稿.md') => call('read', {file_path})
const active = () => new Map([['s', {path: '稿.md'}]])

test('轮次以会话和当前 turn/start 为准，同轮追加不拆步，轮外不沿用上一轮', async () => {
  const other = {id: 'other'}
  const boundary = {openTurnStartSeq: 0, lastTurn: 1, lastStepStartSeq: 1}
  const ctx = {...baseCtx, agents: {turnBoundaryOf: session =>
    session === other ? {openTurnStartSeq: 0, lastTurn: 1} : boundary}}
  const panes = active()
  panes.set(other.id, {path: '稿.md'})
  const begins = []
  const bridge = nativeBridge(ctx, async (_, args) => {
    if (args.action === 'nativeBegin') begins.push(args)
    return {success: true}
  }, panes)
  const change = async session => {
    await bridge(call('edit', {file_path: '稿.md'}, session), async () => ({isError: false}))
    return begins.at(-1)
  }
  const first = await change(defaultSession)
  assert.equal(typeof first.turnId, 'string')
  assert.ok(first.turnId)
  assert.notEqual((await change(other)).turnId, first.turnId)
  // DSH admits next-step input without reopening the current turn.
  boundary.lastStepStartSeq = 8
  const followUp = await change(defaultSession)
  assert.equal(followUp.turnId, first.turnId)
  assert.notEqual(followUp.id, first.id)
  boundary.openTurnStartSeq = null
  assert.equal((await change(defaultSession)).turnId, undefined)
  boundary.openTurnStartSeq = 15
  boundary.lastTurn++
  const next = await change(defaultSession)
  assert.ok(next.turnId)
  assert.notEqual(next.turnId, first.turnId)
})

test('原生操作先让编辑器保存手稿，再原样派发宿主工具并核对结果', async () => {
  const events = []
  const exec = edit('稿.md', {old_string: '旧', new_string: '新'})
  const result = {isError: false, value: 'native output'}
  const bridge = nativeBridge(baseCtx, async (sid, args) => {
    assert.equal(sid, 's')
    events.push(args.action)
    return {success: true}
  }, active())
  const returned = await bridge(exec, async () => {
    events.push('dispatch')
    return result
  })
  assert.equal(returned, result)
  assert.deepEqual(events, ['nativeBegin', 'dispatch', 'nativeEnd'])
  assert.deepEqual(exec.arguments, {file_path: '稿.md', old_string: '旧', new_string: '新'})
})

test('其他文件、远程宿主和非文件工具不经过编辑器桥接', async () => {
  const bridge = nativeBridge(baseCtx, () => {throw Error('must not contact editor')}, active())
  const cases = [
    read('other.md'),
    call('grep', {pattern: '旧', path: 'other.md'}),
    call('grep', {pattern: '旧', include: '*.js'}),
    call('pwsh', {command: "Get-Content '副稿.md'"}),
    call('pwsh', {command: "Copy-Item '稿.md' '副本.md'"}),
    call('bash', {command: "head '稿.md'", workdir: '/other'}),
    call('bash', {command: "echo '稿.md'"}),
    call('apply_patch', {input: '*** Begin Patch\n*** Update File: other.md\n@@\n-a\n+b\n*** End Patch'}),
    {...edit(), host: {id: 'remote'}},
    {...edit(), agent: undefined},
    {...edit(), agent: {session: {id: 'unknown'}}},
  ]
  for (const exec of cases) assert.equal(await bridge(exec, async () => 7), 7, exec.name)
})

test('定位和长行续读同步当前稿，组词结束前不派发，读取中仍可输入', async () => {
  const path = '章节/一 稿.md'
  const {control, createEditor} = createWorkspace()
  const m = createEditor('s')
  const prefix = '长'.repeat(2100)
  await m.run({action:'create', path, text:prefix})
  const bridge = nativeBridge(baseCtx, (_, args) => m.run(args), new Map([['s', {path}]]))
  const tools = [
    call('grep', {path, pattern:'原文'}),
    call('grep', {path:'章节', pattern:'原文', include:'*.md'}),
    call('grep', {pattern:'原文'}),
    call('pwsh', {command:"(Get-Content -Raw -LiteralPath '/work/章节/一 稿.md').Substring(2100)"}),
    call('bash', {command:"tail -c 30 './一 稿.md'", workdir:'章节'}),
  ]
  for (const [i, tool] of tools.entries()) {
    m.set({composing:true})
    m.manual(prefix + '原文' + i)
    let ran = false
    const pending = bridge(tool, async () => {
      ran = true
      assert.equal(m.snapshot().nativeInput, true)
      assert.equal(control.disk(path), prefix + '原文' + i)
      m.manual(prefix + '继续输入')
      return {isError:false}
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(ran, false)
    m.set({composing:false})
    await pending
    assert.ok(ran)
    assert.equal(m.snapshot().text, prefix + '继续输入')
  }
  await m.save()
  assert.equal(control.disk(path), prefix + '继续输入')
})

test('grep 和长行续读在保存失败时停止，不能返回过期正文', async () => {
  const bridge = nativeBridge(baseCtx, async () => ({success:false,error:'保存失败'}), active())
  for (const tool of [call('grep', {pattern:'段落'}), call('pwsh', {command:"Get-Content '.\\稿.md'"})])
    await assert.rejects(bridge(tool, async () => assert.fail('stale read')), /保存失败/)
})

test('仅宿主明确拒绝写入时允许同轮重读，部分提交、已落盘和结果未知均停止', async () => {
  const hooks = new Map(), ends = [], failures = []
  const ctx = {...baseCtx, on:(name, fn) => hooks.set(name,fn)}
  const bridge = nativeBridge(ctx, async (_, args) => {
    if (args.action === 'nativeEnd') ends.push(args)
    return {success:true}
  }, active(), session => failures.push(session))
  const error = code => ({isError:true, error:{info:{code}}})
  const patch = call('apply_patch', {input:'*** Begin Patch\n*** Update File: 稿.md\n@@\n-a\n+b\n*** End Patch'})
  for (const code of ['FS_EDIT_NOT_FOUND','FS_AMBIGUOUS_EDIT','FS_STALE_VERSION','FS_PATCH_MISMATCH','FS_NOT_OBSERVED']) {
    await assert.rejects(bridge(code === 'FS_PATCH_MISMATCH' ? patch : edit(), async () => error(code)), /未写入.*reread/)
    assert.equal(ends.at(-1).stale, true)
    assert.equal(ends.at(-1).committed, false)
  }
  assert.equal(failures.length, 0)
  await bridge(patch, async () => ({isError:false, value:{phase:'commit', operations:[{status:'completed'},{status:'unknown'}]}}))
  assert.equal(ends.at(-1).failed, true)
  assert.equal(ends.at(-1).stale, false)
  const exec = edit()
  await bridge(exec, async () => {
    hooks.get('fs/observed')('/work/稿.md', {kind:'present',version:'v2'}, exec)
    return error('FS_STALE_VERSION')
  })
  assert.equal(ends.at(-1).committed, true)
  assert.equal(ends.at(-1).stale, false)
  await bridge(edit(), async () => ({...error('FS_IO_ERROR'),value:'FS_EDIT_NOT_FOUND'}))
  assert.equal(ends.at(-1).stale, false)
  assert.equal(failures.length, 3)
})

test('编辑器未确认保存时拒绝派发原生工具，失败由宿主结果原样返回', async () => {
  let dispatched = 0
  const bridge = nativeBridge(baseCtx, async () => ({success: false, error: 'offline'}), active())
  await assert.rejects(bridge(edit(), async () => {dispatched++}), /offline/)
  assert.equal(dispatched, 0)

  const failures = []
  const exec = edit()
  const result = {isError: true, value: 'native failed'}
  let calls = 0
  const seen = []
  const failing = nativeBridge({...baseCtx, fs: {...baseCtx.fs, stat: async () => ({version: 'v1'})}},
    async (sid, args) => {
      seen.push(args)
      return ++calls === 1 ? {success: true, version: 'v1'} : {success: true}
    }, active(), session => failures.push(session))
  assert.equal(await failing(exec, async () => result), result)
  assert.deepEqual(failures, [exec.agent.session])
  assert.equal(calls, 2)
  assert.equal(seen[1].action, 'nativeEnd')
  assert.equal(seen[1].failed, true, '宿主工具失败必须在核对时告知编辑器')
  assert.equal(seen[1].committed, false)
})

test('宿主工具抛错时仍做一次核对并释放文件锁，可继续处理同一文件', async () => {
  const events = []
  const bridge = nativeBridge(baseCtx, async (sid, args) => {
    events.push(args)
    return {success: true}
  }, active())
  await assert.rejects(bridge(edit(), async () => {throw Error('committed then lost reply')}), /lost reply/)
  assert.deepEqual(events.map(event => event.action), ['nativeBegin', 'nativeEnd'])
  assert.equal(events[1].failed, true)
  let ran = 0
  assert.equal(await bridge(edit(), async () => {ran++; return {isError: false}}).then(() => true), true)
  assert.equal(ran, 1)
})

test('同一文件的并发原生操作不会同时执行，结束后释放锁', async () => {
  let release
  const wait = new Promise(resolve => {release = resolve})
  const workspaces = new Map([['s', {path: '稿.md'}], ['t', {path: '稿.md'}]])
  const bridge = nativeBridge(baseCtx, async () => ({success: true}), workspaces)
  const first = bridge(edit(), async () => {await wait; return {isError: false}})
  await new Promise(resolve => setTimeout(resolve, 0))
  await assert.rejects(bridge(edit('稿.md', {}, {id: 't'}), async () => {throw Error('must not run')}), /正在执行/)
  release()
  await first
  let ran = 0
  await bridge(edit('稿.md', {}, {id: 't'}), async () => {ran++; return {isError: false}})
  assert.equal(ran, 1)
})

test('nativeBegin 期间被取消时先核对再中止；请求本身抛错时不派发也不重复调用', async () => {
  const abort = new AbortController()
  const events = []
  const bridge = nativeBridge(baseCtx, async (sid, args) => {
    events.push(args.action)
    if (args.action === 'nativeBegin') abort.abort()
    return {success: true}
  }, active())
  await assert.rejects(bridge({...edit(), signal: abort.signal}, async () => {throw Error('must not dispatch')}), {name: 'AbortError'})
  assert.deepEqual(events, ['nativeBegin', 'nativeEnd'])

  const thrown = []
  const failing = nativeBridge(baseCtx, async (sid, args) => {
    thrown.push(args.action)
    if (args.action === 'nativeBegin') throw Error('begin lost')
    return {success: true}
  }, new Map([['s', {path: '稿.md'}]]))
  await assert.rejects(failing(edit(), async () => assert.fail('must not dispatch')), /begin lost/)
  assert.deepEqual(thrown, ['nativeBegin'])
})

test('原生相对路径按会话真实 cwd 解析，而不是一律套工作区根目录', async () => {
  const requests = []
  const context = {...baseCtx, workingDirectory: {ensure: async () => '/work/chapter'}}
  const bridge = nativeBridge(context, async (sid, args) => {requests.push(args); return {success: true}}, new Map([['s', {path: 'chapter/稿.md'}]]))
  await bridge(read('稿.md'), async () => ({isError: false}))
  assert.deepEqual(requests.map(request => request.action), ['nativeBegin', 'nativeEnd'])
  assert.equal(requests[0].path, 'chapter/稿.md')
})

test('无法核对工作区时拒绝原生操作，不接触编辑器也不派发', async () => {
  let contacted = 0, dispatched = 0
  const context = {...baseCtx, workspaceFiles: {scopeOf: async () => null}}
  const bridge = nativeBridge(context, async () => {contacted++; return {success: true}}, active())
  await assert.rejects(bridge(edit(), async () => {dispatched++}), /无法核对文稿工作区/)
  assert.equal(contacted, 0)
  assert.equal(dispatched, 0)
})

test('超过 5 秒未上报的窗格不执行原生操作，也不占用文件锁', async () => {
  const workspaces = new Map([['s', {path: '稿.md', at: Date.now() - 5001}]])
  let contacted = 0, dispatched = 0
  const bridge = nativeBridge(baseCtx, async () => {contacted++; return {success: true}}, workspaces)
  await assert.rejects(bridge(edit(), async () => {dispatched++}), /编辑器未连接/)
  assert.equal(contacted, 0)
  assert.equal(dispatched, 0)
  workspaces.get('s').at = Date.now()
  await bridge(edit(), async () => {dispatched++; return {isError: false}})
  assert.equal(contacted, 2)
  assert.equal(dispatched, 1)
})

test('apply_patch 与 str_replace_editor 也按活动文稿接管，保留原始参数对象', async () => {
  const events = []
  const bridge = nativeBridge(baseCtx, async (s, args) => {events.push(args.action); return {success: true}}, active())
  const patch = {input: '*** Begin Patch\n*** Update File: 稿.md\n@@\n-a\n+b\n*** End Patch'}
  const strReplace = {command: 'view', path: '/work/稿.md'}
  for (const [name, args] of [['apply_patch', patch], ['str_replace_editor', strReplace]]) {
    const exec = call(name, args)
    await bridge(exec, async () => {assert.equal(exec.arguments, args); return {isError: false}})
  }
  assert.deepEqual(events, ['nativeBegin', 'nativeEnd', 'nativeBegin', 'nativeEnd'])

  const untouched = nativeBridge(baseCtx, () => {throw Error('must not contact editor')}, active())
  const other = call('str_replace_editor', {command: 'view', path: '/work/其他.md'})
  await untouched(other, async () => {assert.equal(other.arguments.path, '/work/其他.md'); return 'ok'})
})

test('apply_patch 的 Add、Delete 与 Move 目标也识别为活动稿，其他文件补丁不接管', async () => {
  const actions = []
  const bridge = nativeBridge(baseCtx, async (sid, args) => {actions.push(args.action); return {success: true}}, active())
  for (const input of [
    '*** Begin Patch\n*** Add File: 稿.md\n+新稿\n*** End Patch',
    '*** Begin Patch\n*** Delete File: 稿.md\n*** End Patch',
    '*** Begin Patch\n*** Update File: 稿.md\n*** Move to: 夜.md\n@@\n-a\n+b\n*** End Patch',
  ]) {
    let dispatched = 0
    const exec = call('apply_patch', {input})
    await bridge(exec, async () => {dispatched++; assert.equal(exec.arguments.input, input); return {isError: false}})
    assert.equal(dispatched, 1, input)
  }
  assert.deepEqual(actions, Array(3).fill(['nativeBegin', 'nativeEnd']).flat())

  let contacted = 0
  const untouched = nativeBridge(baseCtx, () => {contacted++; return {success: true}}, active())
  const other = call('apply_patch', {input: '*** Begin Patch\n*** Add File: 其他.md\n+x\n*** End Patch'})
  assert.equal(await untouched(other, async () => 6), 6)
  assert.equal(contacted, 0)
})

test('原生文件意图带上文稿版本：写入要求 replaceIfVersion，编辑与删除带版本，其他文件不附加', async () => {
  const hooks = new Map(), requests = []
  const context = {
    ...baseCtx,
    fs: {...baseCtx.fs, stat: async () => ({version: 'v1'})},
    on: (event, fn) => hooks.set(event, fn),
  }
  const exec = edit()
  exec.token = Symbol('operation')
  const bridge = nativeBridge(context, async (sid, args) => {
    requests.push(args)
    return args.action === 'nativeBegin' ? {success: true, version: 'v1'} : {success: true}
  }, active())
  const result = await bridge(exec, async () => {
    for (const kind of ['write', 'edit', 'delete'])
      assert.deepEqual(await hooks.get('fs/' + kind + '-intent')('/work/稿.md', exec, async () => undefined),
        kind === 'write' ? {kind: 'replaceIfVersion', version: 'v1'} : {version: 'v1'}, kind)
    assert.equal(await hooks.get('fs/edit-intent')('其他.md', exec, async () => 'prior'), 'prior')
    await assert.rejects(hooks.get('fs/write-intent')('/work/稿.md', exec, async () => ({version: 'v0'})), /宿主观察版本与文稿不符/)
    hooks.get('fs/observed')('/work/稿.md', {kind: 'present', version: 'v2'}, exec)
    hooks.get('fs/observed')('其他.md', {kind: 'present', version: 'v9'}, exec)
    return {isError: false}
  })
  assert.deepEqual(result, {isError: false})
  assert.deepEqual(requests.map(request => request.action), ['nativeBegin', 'nativeEnd'])
  assert.equal(requests[1].version, 'v2')
})

test('读取后手改：旧写入和精确修改均拒绝，重读后同轮可继续', async () => {
  let version = 'one'
  const context = {...baseCtx, fs: {...baseCtx.fs, stat: async () => ({version})}}
  let beginVersion = 'one'
  const finishes = []
  const bridge = nativeBridge(context, async (sid, args) => {
    if (args.action === 'nativeBegin') return {success: true, version: beginVersion}
    finishes.push(args)
    return {success: true}
  }, active(), () => assert.fail('known no-write must not block this turn'))
  await bridge(read(), async () => ({isError: false}))
  version = 'two'
  beginVersion = 'two'
  await assert.rejects(bridge(call('write', {file_path: '稿.md', content: '整篇重写'}), async () => assert.fail('must not write')), /读取后文稿已变化/)

  await assert.rejects(bridge(edit(), async () => assert.fail('stale edit')), /未写入.*reread/)
  assert.equal(finishes.at(-1).stale, true)
  assert.equal(finishes.at(-1).committed, false)
  await bridge(read(), async () => ({isError: false}))
  let dispatched = 0
  const exact = await bridge(edit('稿.md', {old_string: '手改', new_string: '新原文'}), async () => {
    dispatched++
    return {isError: false}
  })
  assert.equal(dispatched, 1)
  assert.equal(exact.isError, false)
})

test('同一会话的多个窗口都保存并核对同一文件，各自使用自己的 epoch', async () => {
  let started = 0, ended = 0, dispatched = 0
  const requests = []
  const context = {...baseCtx, fs: {...baseCtx.fs, stat: async () => ({version: 'v1'})}}
  const bridge = nativeBridge(context, async (sid, args, owner) => {
    requests.push({...args, owner})
    if (args.action === 'nativeBegin') {started++; return {success: true, version: 'v1'}}
    if (args.action === 'nativeEnd') {ended++; return {success: true}}
  }, new Map([['s', {path: '稿.md', peers: [
    {path: '稿.md', owner: 'one', epoch: 1},
    {path: '稿.md', owner: 'two', epoch: 5},
  ]}]]))
  await bridge(edit(), async () => {dispatched++; return {isError: false}})
  assert.equal(started, 2)
  assert.equal(ended, 2)
  assert.equal(dispatched, 1)
  assert.deepEqual(requests.filter(request => request.action === 'nativeBegin').map(request => request.owner), ['one', 'two'])
  assert.equal(requests[0].epoch, 1)
  assert.equal(requests[1].epoch, 5)
})

test('多窗口里有一个窗口拒绝保存时，先让已开始的窗口核对回滚再拒绝派发', async () => {
  const actions = []
  const context = {...baseCtx, fs: {...baseCtx.fs, stat: async () => ({version: 'v1'})}}
  const bridge = nativeBridge(context, async (sid, args, owner) => {
    actions.push({action: args.action, owner})
    return args.action === 'nativeBegin' && actions.length === 2
      ? {success: false, error: 'second window unavailable'}
      : {success: true, version: 'v1'}
  }, new Map([['s', {path: '稿.md', peers: [
    {path: '稿.md', owner: 'one', epoch: 1},
    {path: '稿.md', owner: 'two', epoch: 1},
  ]}]]))
  await assert.rejects(bridge(edit(), async () => assert.fail('must not dispatch')), /second window unavailable/)
  assert.deepEqual(actions.map(item => item.action + ':' + item.owner), ['nativeBegin:one', 'nativeBegin:two', 'nativeEnd:one'])
})

test('多窗口都确认后才派发；nativeEnd 只有一个窗口失败时报告且不重放写入', async () => {
  let dispatched = 0
  const bridge = nativeBridge({...baseCtx, fs: {...baseCtx.fs, stat: async () => ({version: 'v1'})}}, async (sid, args, owner) => {
    if (args.action === 'nativeBegin') return {success: true, version: 'v1'}
    return owner === 'two' ? {success: false, error: '窗口二未确认'} : {success: true}
  }, new Map([['s', {path: '稿.md', peers: [
    {path: '稿.md', owner: 'one', epoch: 1},
    {path: '稿.md', owner: 'two', epoch: 1},
  ]}]]))
  await assert.rejects(bridge(edit(), async () => {dispatched++; return {isError: false}}), /窗口二未确认/)
  assert.equal(dispatched, 1)
})

test('多窗口版本缺失或不一致时拒绝派发并结束已开始的窗口，释放文件锁', async () => {
  for (const variant of ['missing', 'mismatch']) {
    let fail = true, dispatched = 0
    const actions = []
    const peers = new Map([['s', {path: '稿.md', peers: [
      {path: '稿.md', owner: 'one', epoch: 1},
      {path: '稿.md', owner: 'two', epoch: 1},
    ]}]])
    const bridge = nativeBridge({...baseCtx, fs: {...baseCtx.fs, stat: async () => ({version: 'v1'})}},
      async (sid, args, owner) => {
        actions.push(args.action + ':' + owner)
        if (args.action === 'nativeBegin') {
          if (!fail) return {success: true, version: 'v1'}
          const version = variant === 'missing' && owner === 'two'
            ? undefined : variant === 'mismatch' && owner === 'two' ? 'v2' : 'v1'
          return {success: true, version}
        }
        return {success: true}
      }, peers)
    await assert.rejects(bridge(edit(), async () => {dispatched++}),
      variant === 'missing' ? /缺少文件版本/ : /版本不一致/)
    assert.equal(dispatched, 0)
    assert.deepEqual(actions, ['nativeBegin:one', 'nativeBegin:two', 'nativeEnd:one', 'nativeEnd:two'])

    fail = false
    actions.length = 0
    await bridge(edit(), async () => {dispatched++; return {isError: false}})
    assert.equal(dispatched, 1)
    assert.deepEqual(actions, ['nativeBegin:one', 'nativeBegin:two', 'nativeEnd:one', 'nativeEnd:two'])
  }
})

test('nativeEnd 确认失败时报告且不重放已执行的写入，后续操作不受残留锁影响', async () => {
  const context = {...baseCtx, fs: {...baseCtx.fs, stat: async () => ({version: 'v1'})}}
  let fail = true
  const requests = []
  const bridge = nativeBridge(context, async (sid, args) => {
    requests.push(args)
    if (args.action === 'nativeBegin') return {success: true, version: 'v1'}
    if (args.action === 'nativeEnd' && fail) return {success: false, error: '版本不符'}
    return {success: true}
  }, active())
  let writes = 0
  await assert.rejects(bridge(edit(), async () => {writes++; return {isError: false}}), /版本不符/)
  assert.equal(writes, 1)
  assert.deepEqual(requests.map(request => request.action), ['nativeBegin', 'nativeEnd'])
  fail = false
  let ran = 0
  await bridge(edit(), async () => {ran++; return {isError: false}})
  assert.equal(ran, 1)
  assert.deepEqual(requests.map(request => request.action), ['nativeBegin', 'nativeEnd', 'nativeBegin', 'nativeEnd'])
})
for(const readCall of [call('grep',{path:'.'}),call('pwsh',{command:"Get-Content '稿.md'"})]){
  test(readCall.name+' 读取后手改须先重读',async()=>{
    let version='v1'
    const bridge=nativeBridge({...baseCtx,fs:{...baseCtx.fs,stat:async()=>({version})}},async()=>({success:true,version}),active())
    await bridge(readCall,async()=>({isError:false}))
    version='v2'
    let writes=0
    const write=()=>bridge(edit(),async()=>{writes++;return {isError:false}})
    await assert.rejects(write(),/reread/)
    assert.equal(writes,0)
    await bridge(read(),async()=>({isError:false}))
    await write()
    assert.equal(writes,1)
  })
}

test('原生全文写入超出 1 MiB 时不能先写盘再报错',async()=>{
  const bridge=nativeBridge(baseCtx,async()=>({success:true}),active())
  let writes=0
  await assert.rejects(bridge(call('write',{file_path:'稿.md',content:'汉'.repeat(350000)}),async()=>{writes++;return {isError:false}}),/1 MiB/)
  assert.equal(writes,0)
})

test('多窗口查找和补丁按各稿分别核对版本和实际提交',async()=>{
  const peers=['a.md','b.md'].map((path,i)=>({path,owner:path,epoch:i}))
  const versions={'a.md':'a1','b.md':'b1'},hooks={},ended=[]
  const ctx={...baseCtx,on:(name,f)=>{hooks[name]=f},fs:{...baseCtx.fs,stat:async file=>({version:versions[posix.basename(file)]})}}
  const bridge=nativeBridge(ctx,async(_,args,owner)=>{
    if(args.action==='nativeEnd')ended.push([owner,args.version,args.committed])
    return {success:true,version:versions[owner]}
  },new Map([['s',{peers}]]))
  await bridge(call('grep',{path:'.'}),async()=>({isError:false}))
  versions['b.md']='changed'
  await assert.rejects(bridge(edit('b.md'),async()=>assert.fail('不能覆盖手改')),/reread/)
  await bridge(read('b.md'),async()=>({isError:false}))
  const exec=call('apply_patch',{input:'*** Begin Patch\n*** Update File: a.md\n@@\n-a\n+b\n*** Update File: b.md\n@@\n-b\n+c\n*** End Patch'})
  ended.length=0
  await bridge(exec,async()=>{
    for(const {path} of peers){
      const target='/work/'+path
      const intent=await hooks['fs/edit-intent'](target,exec,async()=>undefined)
      assert.equal(intent.version,versions[path])
      hooks['fs/observed'](target,{version:path+'-new'},exec)
    }
    return {isError:false}
  })
  assert.deepEqual(ended,[['a.md','a.md-new',true],['b.md','b.md-new',true]])
})
