// L1 单元测试：工作区文稿的文件校验、版本守卫、读写与列表。
// 使用内存文件系统和合成文稿，不访问真实工作区。
import test from 'node:test'
import assert from 'node:assert/strict'
import {posix} from 'node:path'
import {document} from './files.mjs'

const LIMIT = 1024 * 1024

function fixture() {
  const files = new Map()
  const stats = {readBytes: 0, writes: []}
  let revision = 0
  const control = {
    files, stats,
    put(path, text) {
      const version = String(++revision)
      files.set(path, {type: 'file', version, text, size: Buffer.byteLength(text)})
      return version
    },
    putBytes(path, bytes) {
      const version = String(++revision)
      files.set(path, {type: 'file', version, bytes, size: bytes.length})
      return version
    },
    onRead: null,
  }
  const fs = {
    resolve: (path, {cwd = '/'} = {}) => posix.resolve(cwd, path),
    processPath: path => path,
    contains: (root, path) => path.startsWith(root + '/'),
    listDir: async root => {
      const entries = new Map()
      for (const [path, file] of files) {
        if (!path.startsWith(root + '/')) continue
        const [name, ...rest] = path.slice(root.length + 1).split('/')
        if (rest.length) entries.set(name, {name, type: 'directory', target: root + '/' + name, size: 0})
        else if (/\.(md|txt)$/i.test(name)) entries.set(name, {name, type: 'file', target: path, size: file.size})
      }
      return [...entries.values()]
    },
    stat: async path => {
      const file = files.get(path)
      if (!file) throw Object.assign(Error('not found'), {code: 'FS_NOT_FOUND'})
      return {type: file.type ?? 'file', version: file.version, size: file.size}
    },
    readBytes: (path, _signal, limit) => {
      stats.readBytes++
      const file = files.get(path)
      control.onRead?.(path, file)
      const bytes = file.bytes ?? Buffer.from(file.text)
      return bytes.subarray(0, limit)
    },
    writeText(path, text, intent, _signal, policy) {
      stats.writes.push({path, text, intent, policy})
      if (intent.kind === 'createIfAbsent') assert.equal(files.has(path), false, 'create must not overwrite')
      else {
        assert.equal(intent.kind, 'replaceIfVersion')
        if(intent.version!==files.get(path)?.version) throw Object.assign(Error('stale version'),{code:'FS_STALE_VERSION'})
      }
      const version = control.put(path, text)
      return {version}
    },
  }
  const ctx = {
    fs,
    workspaceFiles: {scopeOf: id => id === 's' ? {workspaceRoot: '/work'} : undefined},
  }
  const call = (data = {}) => document(ctx, {sessionId: 's', path: '写作/a.md', ...data})
  return {control, fs, ctx, call}
}

test('列表只返回当前工作区内的 .md/.txt，保留子目录并跳过隐藏项、外部项与超限文件', async () => {
  const {fs, ctx, control} = fixture()
  const entry = (name, type = 'file', target = '/work/' + name, size) => ({name, type, target, size})
  fs.listDir = path => {
    assert.notEqual(path, '/work/node_modules', 'node_modules must not be traversed')
    if (path === '/work/小说') return [entry('初稿.txt', 'file', '/work/小说/初稿.txt', 8)]
    assert.equal(path, '/work')
    return [
      entry('初稿.txt', 'file', '/work/初稿.txt', 8),
      entry('随笔.MD', 'file', '/work/随笔.MD', 8),
      entry('小说', 'directory', '/work/小说'),
      entry('图.png', 'file', '/work/图.png', 8),
      entry('.git', 'directory', '/work/.git'),
      entry('.隐藏.md', 'file', '/work/.隐藏.md', 8),
      entry('外部.md', 'file', '/outside/a.md', 8),
      entry('外部目录', 'directory', '/outside/dir'),
      entry('大.md', 'file', '/work/大.md', LIMIT + 1),
      entry('边界.md', 'file', '/work/边界.md', LIMIT),
      entry('坏:名.md', 'file', '/work/坏:名.md', 8),
      entry('node_modules', 'directory', '/work/node_modules'),
      entry('空目录', 'directory', '/work/空目录'),
    ]
  }
  fs.listDir = ((original) => path => path === '/work/空目录' ? [] : original(path))(fs.listDir)
  const list = () => document(ctx, {sessionId: 's', action: 'list'})
  assert.deepEqual((await list()).paths, ['初稿.txt', '随笔.MD', '边界.md', '小说/初稿.txt'])
  await assert.rejects(document(ctx, {sessionId: 'other', action: 'list'}), /scope/)
  assert.ok(control.files.size === 0)

  fs.listDir = () => []
  assert.deepEqual(await list(), {paths: []})
  fs.listDir = () => {throw Error('denied')}
  await assert.rejects(list(), /denied/)
})

test('create 创建新稿并返回版本，重名保留原件，read 读回正文、版本与工作区', async () => {
  const {call, control} = fixture()
  const first = await call({action: 'create', text: '原稿'})
  assert.equal(typeof first.version, 'string')
  assert.equal(first.workspaceId, '/work')
  assert.equal(first.filePath, '/work/写作/a.md')
  assert.equal(control.files.get('/work/写作/a.md').text, '原稿')
  await assert.rejects(call({action: 'create', text: '覆盖稿'}), error => error.code === 'FS_ALREADY_EXISTS')
  assert.equal(control.files.get('/work/写作/a.md').text, '原稿')

  assert.deepEqual(await call({action: 'read'}), {
    text: '原稿', version: first.version, workspaceId: '/work', filePath: '/work/写作/a.md',
  })
  assert.deepEqual(await call({action: 'list'}), {paths: ['写作/a.md']})
})

test('read 在版本未变时返回 unchanged 而不传输全文；版本或读取中内容变化时重新读取或报错', async () => {
  const {call, control, fs} = fixture()
  const first = await call({action: 'create', text: '原稿'})
  const reads = control.stats.readBytes
  assert.deepEqual(await call({action: 'read', version: first.version}), {unchanged: true, version: first.version})
  assert.equal(control.stats.readBytes, reads, 'unchanged read must not transfer bytes')

  assert.equal(typeof (await call({action: 'read', version: 'stale'})).text, 'string')
  assert.equal(control.stats.readBytes, reads + 1)

  control.onRead = () => control.put('/work/写作/a.md', '读取期间被替换')
  await assert.rejects(call({action: 'read'}), error => /read/.test(error.message))
  control.onRead = null
  control.put('/work/写作/a.md', '新稿')
  const reread = await call({action: 'read', version: first.version})
  assert.equal(reread.text, '新稿')
  assert.equal(reread.unchanged, undefined)
  assert.equal(typeof reread.version, 'string')
  assert.equal(fs.contains('/work', '/work/写作/a.md'), true)
})

test('read 只接受 UTF-8 文本：无效字节、空字符与超过 1 MiB 的文件都报错', async () => {
  const {call, control} = fixture()
  control.putBytes('/work/写作/无效.md', Buffer.from([0xff, 0xfe, 0xfd]))
  await assert.rejects(call({action: 'read', path: '写作/无效.md'}), TypeError)
  control.put('/work/写作/空字符.md', '甲\0乙')
  await assert.rejects(call({action: 'read', path: '写作/空字符.md'}), error => error.message === 'read')
  control.put('/work/写作/超限.md', 'a'.repeat(LIMIT + 1))
  await assert.rejects(call({action: 'read', path: '写作/超限.md'}), error => error.message === 'size')
  control.files.set('/work/写作/目录.md', {type: 'directory', version: 'dir', size: 0})
  await assert.rejects(call({action: 'read', path: '写作/目录.md'}), error => error.message === 'size')
  control.put('/work/写作/边界.md', 'a'.repeat(LIMIT))
  const boundary = await call({action: 'read', path: '写作/边界.md'})
  assert.equal(boundary.text.length, LIMIT)
})

test('save 必须带当前版本；旧版本保存被拒绝且不覆盖已保存正文', async () => {
  const {call, control} = fixture()
  const first = await call({action: 'create', text: '原稿'})
  const saved = await call({action: 'save', ...first, text: '新稿'})
  assert.notEqual(saved.version, first.version)
  assert.equal(control.files.get('/work/写作/a.md').text, '新稿')
  await assert.rejects(call({action: 'save', ...first, text: '旧稿'}), {code:'FS_STALE_VERSION'})
  assert.equal(control.files.get('/work/写作/a.md').text, '新稿')
  assert.equal(control.stats.writes.at(-1).intent.kind, 'replaceIfVersion')
  assert.equal(control.stats.writes.at(-1).intent.version, first.version)
  assert.equal(control.files.get('/work/写作/a.md').version, saved.version)
})

test('拒绝无效作用域、越界或非法路径、非文稿扩展名、非法正文与缺少版本守卫的保存', async () => {
  const {call} = fixture()
  for (const data of [
    {sessionId: 'x'},
    {path: '../a.md'},
    {path: '写作/../a.md'},
    {path: '写作\\..\\a.md'},
    {path: '../../etc/passwd.md'},
    {path: '/work2/a.txt'},
    {path: '/outside/a.md'},
    {path: 'a.js'},
    {path: 'a.md\0.txt'},
    {path: 'a:b.md'},
    {path: ''},
    {path: 42},
  ]) {
    await assert.rejects(call({action: 'create', text: '', ...data}), undefined, JSON.stringify(data))
  }
  for (const data of [
    {text: 'a\0b'},
    {text: '字'.repeat(360000)},
    {text: 123},
    {text: undefined},
  ]) {
    await assert.rejects(call({action: 'create', text: '', ...data}), error => error.message === 'size', JSON.stringify(data))
  }
  const created = await call({action: 'create', text: '甲'})
  await assert.rejects(call({action: 'save', text: '乙'}), error => error.message === 'action')
  await assert.rejects(call({action: 'save', version: '', text: '乙'}), error => error.message === 'action')
  await assert.rejects(call({action: 'save', version: 1, text: '乙'}), error => error.message === 'action')
  await assert.rejects(call({action: 'delete', version: created.version, text: ''}), error => error.message === 'action')
  await assert.rejects(call({action: 'read', path: '不存在.md'}), error => error.code === 'FS_NOT_FOUND')
})

test('大写扩展名与子目录可用，读写保留 BOM、CRLF 与 emoji 原字节', async () => {
  const {call, control} = fixture()
  const raw = '\uFEFF甲🌙\r\n乙\r\n'
  const created = await call({action: 'create', path: '随笔.MD', text: raw})
  assert.equal(control.files.get('/work/随笔.MD').text, raw)
  const read = await call({action: 'read', path: '随笔.MD'})
  assert.equal(read.text, raw)
  assert.equal(read.version, created.version)
  const saved = await call({action: 'save', ...created, path: '随笔.MD', text: raw + '丙\r\n'})
  assert.equal(control.files.get('/work/随笔.MD').text, raw + '丙\r\n')
  assert.equal(typeof saved.version, 'string')
})

test('正文上限按 UTF-8 字节计算：正好 1 MiB 可创建，超过 1 字节即拒绝', async () => {
  const {call, control} = fixture()
  const exact = 'a'.repeat(LIMIT)
  const created = await call({action: 'create', text: exact})
  assert.equal(control.files.get('/work/写作/a.md').text.length, LIMIT)
  assert.equal(typeof created.version, 'string')
  await assert.rejects(call({action: 'create', path: '写作/超.md', text: exact + 'b'}), error => error.message === 'size')
  assert.equal(control.files.has('/work/写作/超.md'), false)

  // 349525 个三字节汉字 + 1 个 ASCII 字节正好是 1 MiB；字符数小于上限不代表字节数合规。
  const multibyte = '字'.repeat(349525) + 'a'
  await call({action: 'create', path: '写作/多字节.md', text: multibyte})
  assert.equal(control.files.get('/work/写作/多字节.md').size, LIMIT)
  await assert.rejects(call({action: 'create', path: '写作/超多字节.md', text: multibyte + '字'}), error => error.message === 'size')
  assert.equal(control.files.has('/work/写作/超多字节.md'), false)
})
