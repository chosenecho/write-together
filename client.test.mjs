// Exercise the editor directly with synthetic manuscripts and an in-memory host.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createWorkspace, createText, nativeWrite} from './tests/helpers/client-harness.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const doc = (text = '正文', path = '父亲.md') => ({action: 'create', path, text})

function setup(text, options) {
  const workspace = createWorkspace(options)
  const m = workspace.createEditor('s1')
  return {control: workspace.control, workspace, m, text: async value => m.run(doc(value))}
}

async function stashOf(workspace, editor, text) {
  editor.manual(text)
  const wasOffline = workspace.control.offline
  workspace.control.offline = true
  assert.equal(await editor.save(), false)
  workspace.control.offline = wasOffline
}

// ── W01 起稿与打开 ────────────────────────────────────────────────

test('W01 新建文稿写入工作区，返回路径、字符数、保存与展示状态', async () => {
  const {control, m} = setup()
  const result = await m.run(createText('第一段\n\n第二段'))
  assert.equal(result.success, true)
  assert.equal(result.path, '父亲.md')
  assert.equal(result.file_path, '父亲.md')
  assert.equal(result.characters, 8)
  assert.equal(result.saved, true)
  assert.equal(result.visible, false)
  assert.equal(result.canUndo, false)
  assert.equal(result.canRedo, false)
  assert.ok(!('documentTarget' in result))
  assert.equal(control.disk('父亲.md'), '第一段\n\n第二段')
  assert.equal(m.snapshot().status, '已保存')
  assert.equal(m.snapshot().dirty, false)
  assert.deepEqual(control.calls.map(call => call.action), ['create'])
})

test('W01 空稿必须显式传空串，不传正文不会隐式创建文件', async () => {
  const {control, m} = setup()
  const missing = await m.run({action: 'create', path: '父亲.md'})
  assert.equal(missing.success, false)
  assert.match(missing.error, /路径和正文/)
  assert.equal(control.files.size, 0)
  assert.equal(m.snapshot().path, '')

  const empty = await m.run({action: 'create', path: '空稿.md', text: ''})
  assert.equal(empty.success, true)
  assert.equal(empty.saved, true)
  assert.equal(empty.characters, 0)
  assert.equal(control.disk('空稿.md'), '')
})

test('W01 重名不覆盖原件；open 打开已有稿，带正文的 open 被拒绝', async () => {
  const {control, m} = setup()
  assert.equal((await m.run(doc('原稿'))).success, true)
  const duplicate = await m.run(doc('覆盖稿'))
  assert.equal(duplicate.success, false)
  assert.match(duplicate.error, /文件已存在|未覆盖/)
  assert.equal(control.disk('父亲.md'), '原稿')
  assert.equal(m.snapshot().text, '原稿')

  const other = createWorkspace({files: {'旧稿.md': '旧正文', '笔记.txt': '纯文本 **不排版**'}})
  const reader = other.createEditor('s1')
  assert.equal((await reader.run({action: 'open', path: '父亲.md'})).success, false)
  assert.equal(reader.snapshot().path, '')
  const opened = await reader.run({action: 'open', path: '旧稿.md'})
  assert.equal(opened.success, true)
  assert.equal(opened.saved, true)
  assert.equal(opened.path, '旧稿.md')
  assert.equal(reader.snapshot().text, '旧正文')
  const withText = await reader.run({action: 'open', path: '旧稿.md', text: '附录'})
  assert.equal(withText.success, false)
  assert.match(withText.error, /路径和正文/)
  assert.equal(other.control.disk('旧稿.md'), '旧正文')

  assert.equal((await reader.run({action: 'open', path: '笔记.txt'})).success, true)
  assert.equal(reader.snapshot().text, '纯文本 **不排版**')
})

test('W01 已移除的操作不能创建、读取或改写文稿', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  for (const action of ['append', 'fill', 'blank', 'longText', 'replace', 'read', 'find']) {
    const result = await m.run({action, path: '父亲.md', text: '旧接口'})
    assert.equal(result.success, false, action)
    assert.equal(result.error, '未知操作')
  }
  assert.equal(control.files.size, 1)
  assert.equal(control.disk('父亲.md'), '原文')
  assert.equal(m.snapshot().text, '原文')
})

// ── W02 阅读与直接编辑 ────────────────────────────────────────────

test('W02 排版/源码切换只改变展示标记，不改正文、不写文件、不改变保存状态', async () => {
  const {control, m} = setup()
  const source = '# 标题\n\n**正文**与[链接](https://example.org)'
  await m.run(doc(source))
  const calls = control.calls.length
  assert.equal(m.snapshot().source, false)
  m.set({source: true})
  assert.equal(m.snapshot().source, true)
  assert.equal(m.snapshot().text, source)
  assert.equal(m.snapshot().dirty, false)
  assert.equal(m.snapshot().status, '已保存')
  m.set({source: false})
  assert.equal(m.snapshot().source, false)
  assert.equal(m.snapshot().text, source)
  assert.equal(control.calls.length, calls)
})

test('W02 排版引用保留原文位置，原生改稿后 Markdown 标记与链接完好', async () => {
  const {control, m} = setup()
  const source = '**父亲**的[手机](street)'
  await m.run(doc(source))
  let payload, summary
  const actions = {insertQuote(text, info) {payload = text; summary = info; return true}}
  m.bind({visible: () => false, paragraphs: () => []})
  const start = source.indexOf('父亲'), end = start + 2
  m.quote({selectionStart: start, selectionEnd: end, plain: '父亲'}, actions)
  assert.equal(payload, '父亲')
  assert.equal(summary.label, '父亲')
  assert.equal(control.disk('父亲.md'), source)
  assert.equal((await m.run({action: 'state'})).excerpt, '父亲')
  await nativeWrite(m, control, '**母亲**的[手机](street)')
  m.select(0, 4)
  const marked = await m.run({action: 'state'})
  assert.equal(marked.excerpt, '**母亲')
  assert.equal(control.disk('父亲.md'), '**母亲**的[手机](street)')
})

// ── W03 查看与定位 ────────────────────────────────────────────────

test('W03 按段落与末段定位并高亮，state 返回行号、片段、段落数与定位目标', async () => {
  const {control, m} = setup()
  const text = '标题\n\n第一段正文\n第二行\n\n末段'
  await m.run(doc(text))
  const result = await m.run({action: 'reveal', paragraph: 2})
  assert.equal(result.success, true)
  assert.equal(result.startLine, 3)
  assert.equal(result.endLine, 3)
  assert.equal(result.excerpt, '第一段正文')
  assert.equal(result.length, 5)
  assert.equal(typeof result.target, 'string')
  assert.equal(m.snapshot().mark.start, text.indexOf('第一段正文'))
  assert.equal(m.snapshot().mark.end, text.indexOf('第一段正文') + 5)
  assert.equal(control.disk('父亲.md'), text)

  const state = await m.run({action: 'state'})
  assert.equal(state.target, result.target)
  assert.equal(state.paragraphs, 4)
  assert.equal(state.startLine, 3)
  assert.equal(state.endLine, 3)
  assert.equal(state.excerpt, '第一段正文')
  assert.equal(state.length, 5)
  assert.equal(state.characters, Array.from(text).length)
  assert.equal(state.saved, true)

  const last = await m.run({action: 'reveal', paragraph: -1})
  assert.equal(last.success, true)
  assert.equal(last.excerpt, '末段')
  assert.equal(last.startLine, 6)
  for (const paragraph of [0, 2.5, 99]) {
    const missing = await m.run({action: 'reveal', paragraph})
    assert.equal(missing.success, false, String(paragraph))
    assert.equal(missing.error, '没有该段落')
  }
  assert.equal(control.disk('父亲.md'), text)
})

test('W03 原文定位：唯一匹配直接命中，多次匹配必须指定 occurrence，找不到时说明', async () => {
  const {control, m} = setup()
  const text = '灯亮了。桥边有人。灯亮了。'
  await m.run(doc(text))
  const ambiguous = await m.run({action: 'reveal', query: '灯亮了。'})
  assert.equal(ambiguous.success, false)
  assert.match(ambiguous.error, /共匹配 2 处.*occurrence/)
  assert.equal(m.snapshot().mark, null)
  assert.equal((await m.run({action: 'state'})).target, undefined)

  const second = await m.run({action: 'reveal', query: '灯亮了。', occurrence: 2})
  assert.equal(second.success, true)
  assert.equal(second.excerpt, '灯亮了。')
  assert.equal(m.snapshot().mark.start, 9)
  assert.equal(m.snapshot().mark.end, 13)

  const first = await m.run({action: 'reveal', query: '灯亮了。', occurrence: 1})
  assert.equal(first.success, true)
  assert.equal(m.snapshot().mark.start, 0)

  const unique = await m.run({action: 'reveal', query: '桥边有人。'})
  assert.equal(unique.success, true)
  assert.equal(unique.excerpt, '桥边有人。')

  for (const [args, pattern] of [
    [{query: '不存在'}, /未找到对应文字/],
    [{query: '灯亮了。', occurrence: 3}, /未找到对应文字/],
    [{query: '灯亮了。', occurrence: 0}, /从 1 开始/],
    [{query: '灯亮了。', occurrence: -1}, /从 1 开始/],
    [{query: '灯亮了。', occurrence: 1.5}, /从 1 开始/],
  ]) {
    const bad = await m.run({action: 'reveal', ...args})
    assert.equal(bad.success, false, JSON.stringify(args))
    assert.match(bad.error, pattern)
  }
  assert.equal(control.disk('父亲.md'), text)
  assert.equal(control.calls.filter(call => call.action === 'save').length, 0)
})

test('W03 state 不展开视图，reveal 可定位超长行末尾且不写文件', async () => {
  const {control, m} = setup()
  const text = '前'.repeat(3100) + '尾'
  await m.run(doc(text))
  let shows = 0
  const show = () => shows++
  const state = await m.run({action: 'state'}, show)
  assert.equal(state.characters, 3101)
  assert.equal(state.paragraphs, 1)
  assert.equal(state.saved, true)
  assert.equal(state.visible, false)
  assert.equal(state.visibleParagraphs, undefined)
  assert.ok(!('text' in state))
  const hit = await m.run({action: 'reveal', query: '尾'})
  assert.equal(hit.success, true)
  assert.equal(hit.excerpt, '尾')
  assert.equal(shows, 0)
  assert.equal(control.disk('父亲.md'), text)
  assert.equal(control.calls.filter(call => call.action === 'save').length, 0)
})

test('W03 原生读取与长行定位保留完整 Unicode 字符', async () => {
  const {control, m} = setup()
  const text = '甲'.repeat(2999) + '🌙尾'
  await m.run(doc(text))
  const {path} = await m.run({action: 'state'})
  const begin = await m.run({action: 'nativeBegin', id: 'read', path, reading: true})
  assert.equal(begin.success, true)
  assert.equal(control.disk(path), text)
  assert.ok((await m.run({action: 'nativeEnd', id: 'read'})).success)
  const hit = await m.run({action: 'reveal', query: '🌙尾'})
  assert.equal(hit.excerpt, '🌙尾')
  assert.equal(m.snapshot().mark.start, 2999)
  assert.equal(m.snapshot().mark.end, text.length)
  assert.equal(m.snapshot().canUndo, false)
})

test('W03 state 返回选区跨越的物理行号范围与原始片段', async () => {
  const {m} = setup()
  await m.run(doc('标题\n\n目标\n第二行\n总结'))
  m.select(4, 10)
  const result = await m.run({action: 'state'})
  assert.equal(result.startLine, 3)
  assert.equal(result.endLine, 4)
  assert.equal(result.excerpt, '目标\n第二行')
  assert.equal(result.length, 6)
  assert.equal((await m.run({action: 'reveal', target: result.target})).excerpt, result.excerpt)
})

test('W03 未打开文稿时 state 仍可查询，定位会报告未打开', async () => {
  const {control, m} = setup()
  const state = await m.run({action: 'state'})
  assert.equal(state.success, true)
  assert.equal(state.path, '')
  assert.equal(state.saved, false)
  assert.equal(state.paragraphs, 0)
  const reveal = await m.run({action: 'reveal', paragraph: 1})
  assert.equal(reveal.success, false)
  assert.equal(reveal.error, '未打开文稿')
  assert.equal(control.calls.length, 0)
})

// ── W04 引用与讨论 ────────────────────────────────────────────────

test('W04 引用发送完整选文，预览最多 16 个字素，定位目标留在编辑器', async () => {
  const {control, m} = setup()
  const long = '一二三四五六七八九十甲乙丙丁戊己庚'
  const text = long + '\n第二段'
  await m.run(doc(text))
  let payload, summary
  const actions = {insertQuote(value, info) {payload = value; summary = info; return true}}
  m.quote({selectionStart: 0, selectionEnd: text.length}, actions)
  assert.equal(payload, text)
  assert.equal(summary.label, '一二三四五六七八九十甲乙丙丁戊己…')
  assert.equal(summary.title, summary.label)
  assert.equal(summary.body, '')
  assert.equal(m.snapshot().selected, false)
  assert.equal(control.disk('父亲.md'), text)
  const quoted = await m.run({action: 'state'})
  assert.equal(typeof quoted.target, 'string')
  assert.equal(quoted.excerpt, text)
  assert.equal(quoted.length, text.length)

  const exact = long.slice(0, 16)
  m.quote({selectionStart: 0, selectionEnd: 16}, actions)
  assert.equal(payload, exact)
  assert.equal(summary.label, exact)
  assert.ok(!summary.label.endsWith('…'))

  const spaced = '  第一行\n\n  第二行  '
  await m.run({action: 'create', path: '摘录.md', text: spaced})
  m.quote({selectionStart: 0, selectionEnd: spaced.length}, actions)
  assert.equal(payload, spaced)
  assert.equal(summary.label, '第一行 第二行')

  const family = '👩‍👩‍👧‍👦'
  const graphemes = family.repeat(17) + '尾'
  await m.run({action: 'create', path: '字素.md', text: graphemes})
  m.quote({selectionStart: 0, selectionEnd: graphemes.length}, actions)
  assert.equal(payload, graphemes)
  assert.equal(summary.label, family.repeat(16) + '…', '16 个字素而不是 16 个 UTF-16 代码单元')
})

test('W04 引用的第二处重复文字保留独立目标，只替换被引用的那一处', async () => {
  const {control, m} = setup()
  const text = '电话里就只剩下电，这是后半部分。\n第二行，末尾验证'
  await m.run(doc(text + '\n' + text))
  let payload, summary
  const actions = {insertQuote(value, info) {payload = value; summary = info; return true}}
  m.quote({selectionStart: text.length + 1, selectionEnd: text.length * 2 + 1}, actions)
  assert.equal(payload, text)
  assert.equal(summary.label, '电话里就只剩下电，这是后半部分。…')
  const location = await m.run({action: 'state'})
  assert.deepEqual([location.start, location.end, location.startLine, location.endLine, location.excerpt],
    [text.length + 1, text.length * 2 + 1, 3, 4, text])
  assert.equal(control.disk('父亲.md'), text + '\n' + text)
  await nativeWrite(m, control, control.disk('父亲.md').slice(0,location.start)+'新句'+control.disk('父亲.md').slice(location.end))
  assert.equal(control.disk('父亲.md'), text + '\n新句')
  m.quote({selectionStart: 0, selectionEnd: 8}, actions)
  assert.equal(summary.label, '电话里就只剩下电')
})

test('W04 手稿未保存或保存失败时仍可引用，并保留保存错误', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  m.manual('暂存稿')
  control.offline = true
  assert.equal(await m.save(), false)
  const status = m.snapshot().status
  assert.notEqual(status, '已保存')
  assert.equal(m.snapshot().dirty, true)
  let quoted
  m.select(0, 3)
  m.quote({selectionStart: 0, selectionEnd: 3}, {insertQuote(text) {quoted = text; return true}})
  assert.equal(quoted, '暂存稿')
  assert.equal(m.snapshot().status, status)
  assert.equal(m.snapshot().dirty, true)
  assert.ok((await m.run({action: 'state'})).target)
  assert.equal(control.disk('父亲.md'), '原文')
})

test('W04 空白选区和宿主拒绝引用时给出提示，不插入引用', async () => {
  const {control, m} = setup()
  await m.run(doc('  正文  '))
  let inserted = 0
  const actions = {insertQuote() {inserted++; return true}}
  m.quote({selectionStart: 0, selectionEnd: 0}, actions)
  assert.equal(m.snapshot().status, '请先选中文字')
  m.quote({selectionStart: 0, selectionEnd: 2}, actions)
  assert.equal(m.snapshot().status, '请先选中文字')
  assert.equal(inserted, 0)
  m.quote({selectionStart: 2, selectionEnd: 4}, {insertQuote() {return false}})
  assert.equal(m.snapshot().status, '请切换到普通对话模式再引用')
  assert.equal(inserted, 0)
  assert.equal(control.disk('父亲.md'), '  正文  ')
})

// ── W05 按委托范围修改 ────────────────────────────────────────────

test('W05 局部替换、前后插入与删除只影响目标并立即保存', async () => {
  const {control, m} = setup()
  await m.run(doc('甲\n乙\n丙'))
  const target = await m.run({action: 'reveal', paragraph: 2})
  assert.equal(target.excerpt, '乙')
  for (const updated of ['甲\n乙（补）\n丙', '序：甲\n乙（补）\n丙', '序：甲\n乙\n丙']) {
    await nativeWrite(m, control, updated)
    assert.equal(control.disk('父亲.md'), updated)
    assert.equal(m.snapshot().dirty, false)
  }
  assert.equal(control.calls.filter(call => call.action === 'save').length, 0, '已提交的修改不重复写回')
})

test('W05 同一句重复出现时按 occurrence 精确替换第 N 处并保留撤销', async () => {
  const {control, m} = setup()
  await m.run(doc('自行车，自行车，自行车'))
  const hit = await m.run({action: 'reveal', query: '自行车', occurrence: 2})
  assert.ok(hit.success)
  assert.equal(m.snapshot().mark.start, 4)
  await nativeWrite(m, control, control.disk('父亲.md').slice(0,hit.start)+'摩托车'+control.disk('父亲.md').slice(hit.end))
  assert.equal(control.disk('父亲.md'), '自行车，摩托车，自行车')
  assert.equal((await m.run({action: 'undo'})).success, true)
  assert.equal(control.disk('父亲.md'), '自行车，自行车，自行车')
  assert.equal((await m.run({action: 'redo'})).success, true)
  assert.equal(control.disk('父亲.md'), '自行车，摩托车，自行车')
})

test('W05 原生整篇重写后，撤销恢复最新手稿', async () => {
  const {control, m} = setup()
  await m.run(doc('初稿'))
  m.manual('手工初稿')
  await nativeWrite(m, control, '整篇新稿')
  assert.equal(control.disk('父亲.md'), '整篇新稿')
  assert.equal((await m.run({action: 'undo'})).success, true)
  assert.equal(control.disk('父亲.md'), '手工初稿')
  assert.equal((await m.run({action: 'redo'})).success, true)
  assert.equal(control.disk('父亲.md'), '整篇新稿')
})

test('W05 无效及歧义定位不写文件也不进历史', async () => {
  const {control, m} = setup()
  await m.run(doc('甲甲'))
  for (const args of [{target: 'missing'}, {query: '甲'}, {query: '不存在'}, {query: '甲甲', occurrence: 0}]) {
    const result = await m.run({action: 'reveal', ...args})
    assert.equal(result.success, false, JSON.stringify(args))
    assert.equal(control.disk('父亲.md'), '甲甲', JSON.stringify(args))
  }
  assert.equal(m.snapshot().text, '甲甲')
  assert.equal(m.snapshot().dirty, false)
  assert.equal(m.snapshot().canUndo, false)
  assert.equal(control.calls.filter(call => call.action === 'save').length, 0)
})

test('W05 原生操作没有改变正文时不进历史，改动后旧目标失效', async () => {
  const {control, m} = setup()
  await m.run(doc('甲乙'))
  await nativeWrite(m, control, '甲乙')
  assert.equal(m.snapshot().canUndo, false)
  const located = await m.run({action: 'reveal', query: '乙'})
  await nativeWrite(m, control, '甲丙')
  const stale = await m.run({action: 'reveal', target: located.target})
  assert.equal(stale.success, false)
  assert.equal(stale.error, '目标已过期，请重新定位')
  assert.equal(control.disk('父亲.md'), '甲丙')
})

// ── W06 手改与 AI 操作交替 ────────────────────────────────────────

test('W06 目标前的手改会移动目标；目标外手改在替换、撤销和重做后都保留', async () => {
  const {control, m} = setup()
  await m.run(doc('甲乙丙丁戊'))
  const {target} = await m.run({action: 'reveal', query: '乙丙'})
  m.manual('前文甲乙丙丁戊')
  assert.equal(await m.save(), true)
  assert.equal((await m.run({action: 'state'})).target, target)
  await nativeWrite(m, control, '前文甲AI丁戊')
  assert.equal(control.disk('父亲.md'), '前文甲AI丁戊')
  assert.equal((await m.run({action: 'undo'})).success, true)
  assert.equal(control.disk('父亲.md'), '前文甲乙丙丁戊')
  assert.equal((await m.run({action: 'redo'})).success, true)
  assert.equal(control.disk('父亲.md'), '前文甲AI丁戊')
})

test('W06 目标内发生手改，核对当前稿后改写，撤销恢复手改版本', async () => {
  const {control, m} = setup()
  await m.run(doc('标题\n旧开头\n后文'))
  await m.run({action: 'reveal', query: '旧开头'})
  m.select(0, 2)
  m.manual('新标题\n旧开头\n后文')
  m.manual('新标题\n人工开头\n后文')
  const hit = await m.run({action: 'reveal', paragraph: 2})
  assert.equal(hit.excerpt, '人工开头')
  await nativeWrite(m, control, '新标题\nAI开头\n后文')
  assert.equal(control.disk('父亲.md'), '新标题\nAI开头\n后文')
  assert.equal((await m.run({action: 'undo'})).success, true)
  assert.equal(m.snapshot().text, '新标题\n人工开头\n后文')
  assert.equal(control.disk('父亲.md'), '新标题\n人工开头\n后文')
  assert.equal((await m.run({action: 'redo'})).success, true)
  assert.equal(control.disk('父亲.md'), '新标题\nAI开头\n后文')
})

test('W06 手改跨出目标边界或删光目标文字后旧目标失效，局部改写不会扩大到全文', async () => {
  for (const text of ['全新手稿', '新开头丙丁戊', '甲乙新结尾', '甲丁戊', '前甲乙丙丁戊后']) {
    const {control, m} = setup()
    await m.run(doc('甲乙丙丁戊'))
    const {target} = await m.run({action: 'reveal', query: '乙丙'})
    m.manual(text)
    assert.equal(await m.save(), true)
    assert.equal((await m.run({action: 'state'})).target, undefined, text)
    const result = await m.run({action: 'reveal', target})
    assert.equal(result.success, false, text)
    assert.equal(control.disk('父亲.md'), text, text)
  }
})

test('W06 整篇改写等待输入法完成，完成后撤销回到最新手稿', async () => {
  const {control, m} = setup()
  await m.run(doc('初稿'))
  m.set({composing: true})
  let settled = false
  const writing = nativeWrite(m, control, '新稿').then(() => { settled = true })
  m.manual('初稿和手动输入')
  await sleep(30)
  assert.equal(settled, false)
  assert.equal(control.disk('父亲.md'), '初稿')
  m.set({composing: false})
  await writing
  assert.equal(m.snapshot().text, '新稿')
  assert.equal(control.disk('父亲.md'), '新稿')
  assert.equal((await m.run({action: 'undo'})).success, true)
  assert.equal(m.snapshot().text, '初稿和手动输入')
  assert.equal(control.disk('父亲.md'), '初稿和手动输入')
})

test('W06 原生读取/写入前保存手稿，写入后同步正文并进入 AI 撤销历史', async () => {
  const {control, m} = setup()
  await m.run(doc('前文\n旧定义\n后文'))
  m.manual('手改前文\n旧定义\n后文')
  const begin = await m.run({action: 'nativeBegin', id: 'n', path: '父亲.md'})
  assert.equal(begin.success, true)
  assert.equal(begin.version, control.version('父亲.md'))
  assert.equal(control.disk('父亲.md'), '手改前文\n旧定义\n后文')
  assert.equal(m.snapshot().busy, true)
  assert.equal(m.snapshot().text, '手改前文\n旧定义\n后文')
  control.put('父亲.md', '手改前文\n新定义\n后文')
  const end = await m.run({action: 'nativeEnd', id: 'n'})
  assert.equal(end.success, true)
  assert.equal(m.snapshot().busy, false)
  assert.equal(m.snapshot().text, '手改前文\n新定义\n后文')
  assert.equal(m.snapshot().dirty, false)
  assert.equal(m.snapshot().status, '已同步')
  assert.ok((await m.run({action: 'undo'})).success)
  assert.equal(control.disk('父亲.md'), '手改前文\n旧定义\n后文')
  assert.ok((await m.run({action: 'redo'})).success)
  assert.equal(control.disk('父亲.md'), '手改前文\n新定义\n后文')
})

test('W06 原生工具等待组词结束后才保存和进入忙碌状态', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  m.set({composing: true})
  m.manual('原文加字')
  let settled = false
  const pending = m.run({action: 'nativeBegin', id: 'n', path: '父亲.md'}).then(result => {settled = true; return result})
  await sleep(40)
  assert.equal(settled, false)
  assert.equal(control.disk('父亲.md'), '原文')
  assert.equal(m.snapshot().busy, false)
  m.set({composing: false})
  const begin = await pending
  assert.equal(begin.success, true)
  assert.equal(control.disk('父亲.md'), '原文加字')
  assert.equal(m.snapshot().busy, true)
  assert.equal(m.snapshot().text, '原文加字')
  assert.equal((await m.run({action: 'nativeEnd', id: 'n'})).success, true)
  assert.equal(m.snapshot().busy, false)
  assert.equal(control.disk('父亲.md'), '原文加字')
})

test('W06 原生 begin 在保存失败或目标文稿不符时拒绝进入原生操作，保留手稿', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  m.manual('手稿')
  control.failSaves = () => '磁盘写入失败'
  const failed = await m.run({action: 'nativeBegin', id: 'n', path: '父亲.md'})
  assert.equal(failed.success, false)
  assert.equal(failed.error, '磁盘写入失败')
  assert.equal(m.snapshot().text, '手稿')
  assert.equal(m.snapshot().busy, false)
  assert.equal(m.snapshot().dirty, true)
  control.failSaves = null
  const wrong = await m.run({action: 'nativeBegin', id: 'n', path: '另一篇.md'})
  assert.equal(wrong.success, false)
  assert.equal(wrong.error, '文稿已切换')
  assert.equal(m.snapshot().busy, false)
  assert.equal(m.snapshot().text, '手稿')
  assert.equal(await m.save(), true)
  assert.equal(control.disk('父亲.md'), '手稿')
})

test('W06 保存期间出现新输入和组词，读取等最新提交后开始，允许继续输入', async () => {
  const {m, control} = setup()
  const path = '父亲.md'
  await m.run(doc('原文'))
  m.manual('手改')
  const gate = Promise.withResolvers()
  control.saveGate = gate.promise
  const pending = m.run({action: 'nativeBegin', id: 'read', path, reading: true})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(m.snapshot().saving, true)
  m.set({composing: true})
  m.manual('手改下')
  gate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(control.disk(path), '手改')
  assert.equal(m.snapshot().busy, false)
  m.manual('手改下雪')
  m.set({composing: false})
  assert.equal((await pending).success, true)
  assert.equal(control.disk(path), '手改下雪')
  assert.equal(m.snapshot().nativeInput, true)
  m.manual('手改下雪和结尾')
  assert.ok((await m.run({action: 'nativeEnd', id: 'read'})).success)
  assert.equal(m.snapshot().dirty, true)
  await nativeWrite(m, control, '手改大雪和结尾')
  assert.ok((await m.run({action: 'undo'})).success)
  assert.equal(control.disk(path), '手改下雪和结尾')
})

test('W06 原文未命中且磁盘未变时，仍可撤销之前的改稿', async () => {
  const {m, control} = setup()
  await m.run(doc('原文'))
  await nativeWrite(m, control, '润色')
  assert.ok((await m.run({action: 'nativeBegin', id: 'n', path: '父亲.md'})).success)
  assert.ok((await m.run({action: 'nativeEnd', id: 'n', failed: true, committed: false, stale: true})).success)
  assert.ok((await m.run({action: 'undo'})).success)
  assert.equal(control.disk('父亲.md'), '原文')
})

test('W06 确认未写入且磁盘已变化时同步新版本，清空旧历史，允许继续改稿', async () => {
  const {m, control} = setup()
  const path = '父亲.md'
  await m.run(doc('原文'))
  await nativeWrite(m, control, '旧修改')
  assert.ok((await m.run({action: 'nativeBegin', id: 'n', path})).success)
  assert.equal(m.snapshot().nativeInput, false)
  const version = control.put(path, '\uFEFF下雪\r\n新结尾')
  const result = await m.run({action: 'nativeEnd', id: 'n', failed: true, committed: false, stale: true})
  assert.ok(result.success)
  assert.equal(m.snapshot().text, '下雪\n新结尾')
  assert.equal(m.snapshot().version, version)
  assert.equal(m.snapshot().busy, false)
  assert.equal(m.snapshot().canUndo, false)
  assert.equal(m.snapshot().nativeConflict, false)
  assert.equal(control.calls.filter(c => c.action === 'save').length, 0)
  await nativeWrite(m, control, '\uFEFF大雪\r\n新结尾')
  assert.ok((await m.run({action: 'undo'})).success)
  assert.equal(control.disk(path), '\uFEFF下雪\r\n新结尾')
})

test('W06 过期时有未保存输入或写入未确认，不用新文件覆盖本地稿', async () => {
  for (const stale of [true, false]) {
    const {m, control} = setup()
    const path = '父亲.md'
    await m.run(doc('原文'))
    assert.ok((await m.run({action: 'nativeBegin', id: 'n', path})).success)
    if (stale) m.manual('迟到的本地输入')
    control.put(path, '文件已变化')
    const result = await m.run({action: 'nativeEnd', id: 'n', failed: true, committed: false, stale})
    assert.equal(result.success, false)
    assert.equal(m.snapshot().busy, false)
    assert.equal(m.snapshot().nativeConflict, true)
    assert.equal(m.snapshot().text, stale ? '迟到的本地输入' : '原文')
    if (stale) assert.ok(control.drafts().some(d => d.text === '迟到的本地输入'))
    assert.equal((await m.run({action: 'nativeBegin', id: 'again', path})).success, false)
    assert.equal(control.disk(path), '文件已变化')
  }
})

test('W06 多处改稿保留中间选区和原文位置，不主动滚动', async () => {
  const {m, control} = setup()
  await m.run(doc('甲\n**🌙原文**\n乙'))
  let reveals = 0
  m.bind({visible: () => true, paragraphs: () => [1,3], reveal: () => ++reveals})
  m.select(4, 8)
  await nativeWrite(m, control, '第一行\n**🌙原文**\n尾声')
  await sleep(10)
  assert.equal(reveals, 0)
  assert.deepEqual(m.snapshot().selected, {start: 6, end: 10})
  const state = await m.run({action: 'state'})
  assert.deepEqual([state.start, state.end, state.excerpt], [6, 10, '🌙原文'])
})

test('W06 原生操作进行中拒绝重复进入；结束时读取失败进入冲突并保留本地稿', async t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const {control, m} = setup()
  await m.run(doc('原文'))
  assert.equal((await m.run({action: 'nativeBegin', id: 'n', path: '父亲.md'})).success, true)
  const again = await m.run({action: 'nativeBegin', id: 'second', path: '父亲.md'})
  assert.equal(again.success, false)
  assert.equal(again.error, '文稿已有文件操作')
  assert.equal(m.snapshot().busy, true)
  m.manual('本地改动')
  control.offline = true
  const ended = await m.run({action: 'nativeEnd', id: 'n'})
  assert.equal(ended.success, false)
  assert.equal(ended.error, '连接失败，请检查文稿保存状态')
  assert.equal(m.snapshot().busy, false)
  assert.equal(m.snapshot().nativeConflict, true)
  assert.equal(m.snapshot().dirty, true)
  assert.equal(m.snapshot().text, '本地改动')
  assert.match(m.snapshot().status, /连接失败/)
  assert.ok(control.drafts().some(draft => draft.text === '本地改动'))
  const late = await m.run({action: 'nativeEnd', id: 'n'})
  assert.equal(late.success, false)
  assert.match(late.error, /身份不符/)
  control.offline = false
  t.mock.timers.tick(700)
  assert.equal(control.disk('父亲.md'), '原文')
  assert.equal(await m.save(), false)
})

test('W06 原生文件操作超时后恢复编辑、保留冲突草稿并允许另存本地稿', async t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const {control, m} = setup()
  await m.run(doc('原文'))
  assert.equal((await m.run({action: 'nativeBegin', id: 'slow', path: '父亲.md'})).success, true)
  assert.equal(m.snapshot().busy, true)
  t.mock.timers.tick(45000)
  assert.equal(m.snapshot().busy, false)
  assert.equal(m.snapshot().nativeInput, false)
  assert.equal(m.snapshot().nativeConflict, true)
  assert.equal(m.snapshot().error, true)
  assert.match(m.snapshot().status, /未确认.*核对/)
  m.manual('超时后的本地输入')
  m.flushStash()
  assert.ok(control.drafts().some(draft => draft.text === '超时后的本地输入'))
  assert.equal(await m.save(), false)
  const late = await m.run({action: 'nativeEnd', id: 'slow'})
  assert.equal(late.success, false)
  assert.match(late.error, /身份不符/)
  assert.equal(m.snapshot().text, '超时后的本地输入')
  assert.equal(await m.open('copy', '父亲-超时副本.md'), true)
  assert.equal(control.disk('父亲-超时副本.md'), '超时后的本地输入')
  assert.equal(control.disk('父亲.md'), '原文')
})

test('W06 原生写入期间本地输入与磁盘修改冲突：保留草稿、暂停自动保存，不静默覆盖', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  assert.equal((await m.run({action: 'nativeBegin', id: 'n', path: '父亲.md'})).success, true)
  m.manual('本地输入')
  control.put('父亲.md', '磁盘修改')
  const late = await m.run({action: 'nativeEnd', id: 'wrong'})
  assert.equal(late.success, false)
  assert.equal(late.error, '文件操作身份不符，未同步')
  assert.equal(m.snapshot().busy, true)
  const end = await m.run({action: 'nativeEnd', id: 'n'})
  assert.equal(end.success, false)
  assert.equal(end.error, '文件操作期间正文发生变化，已保留本地草稿，请核对磁盘文件')
  assert.equal(m.snapshot().busy, false)
  assert.equal(m.snapshot().text, '本地输入')
  assert.equal(m.snapshot().nativeConflict, true)
  assert.equal(m.snapshot().dirty, true)
  assert.match(m.snapshot().status, /冲突|核对磁盘/)
  assert.ok(control.drafts().some(draft => draft.text === '本地输入'))
  await sleep(700)
  assert.equal(control.disk('父亲.md'), '磁盘修改')
  assert.equal(await m.save(), false)
  assert.equal(control.disk('父亲.md'), '磁盘修改')

  assert.equal(await m.open('copy', '父亲-副本.md'), true)
  assert.equal(control.disk('父亲-副本.md'), '本地输入')
  assert.equal(control.disk('父亲.md'), '磁盘修改')
  assert.equal(m.snapshot().nativeConflict, false)
  assert.equal(m.snapshot().path, '父亲-副本.md')
})

test('W06 原生读取期间磁盘与本地同时变化时进入冲突，本地草稿与磁盘版本都保留', async () => {
  const {control, m} = setup()
  await m.run(doc('原始磁盘'))
  assert.equal((await m.run({action: 'nativeBegin', id: 'r', path: '父亲.md', reading: true})).success, true)
  m.manual('本地手稿')
  control.put('父亲.md', '外部更新')
  const end = await m.run({action: 'nativeEnd', id: 'r'})
  assert.equal(end.success, false)
  assert.match(end.error, /正文发生变化|冲突/)
  assert.equal(m.snapshot().text, '本地手稿')
  assert.equal(m.snapshot().dirty, true)
  assert.equal(m.snapshot().nativeConflict, true)
  assert.equal(m.snapshot().busy, false)
  assert.equal(control.disk('父亲.md'), '外部更新')
  assert.ok(control.drafts().some(draft => draft.text === '本地手稿'))
  await sleep(700)
  assert.equal(control.disk('父亲.md'), '外部更新')
  assert.equal(await m.save(), false)
})

test('W06 原生读取更新干净预览；读取期间有新输入时随后自动保存本地稿', async () => {
  const clean = setup()
  await clean.m.run(doc('打开时的内容'))
  assert.equal((await clean.m.run({action: 'nativeBegin', id: 'r', path: '父亲.md', reading: true})).success, true)
  clean.control.put('父亲.md', '读取前的外部更新')
  const refreshed = await clean.m.run({action: 'nativeEnd', id: 'r', version: clean.control.version('父亲.md')})
  assert.equal(refreshed.success, true)
  assert.equal(clean.m.snapshot().text, '读取前的外部更新')
  assert.equal(clean.m.snapshot().dirty, false)
  assert.equal(clean.m.snapshot().status, '已同步')

  const local = setup()
  await local.m.run(doc('打开时的内容'))
  assert.equal((await local.m.run({action: 'nativeBegin', id: 'r', path: '父亲.md', reading: true})).success, true)
  local.m.manual('读取期间输入')
  const end = await local.m.run({action: 'nativeEnd', id: 'r'})
  assert.equal(end.success, true)
  assert.equal(local.m.snapshot().text, '读取期间输入')
  assert.equal(local.m.snapshot().dirty, true)
  assert.equal(local.control.disk('父亲.md'), '打开时的内容')
  await sleep(700)
  assert.equal(local.control.disk('父亲.md'), '读取期间输入')
  assert.equal(local.m.snapshot().dirty, false)
})

test('W06 原生同步保留 BOM、CRLF 与 emoji，之后的手改可撤销而不丢失', async () => {
  const {control, m} = setup()
  await m.run(doc('\uFEFF甲🌙\r\n旧定义\r\n后文\r\n'))
  assert.equal(m.snapshot().bom, '\uFEFF')
  assert.equal(m.snapshot().eol, '\r\n')
  assert.equal(m.snapshot().text, '甲🌙\n旧定义\n后文\n')
  assert.equal((await m.run({action: 'nativeBegin', id: 'n', path: '父亲.md'})).success, true)
  control.put('父亲.md', '\uFEFF甲🌙\r\n新定义\r\n后文\r\n')
  assert.equal((await m.run({action: 'nativeEnd', id: 'n'})).success, true)
  m.manual('新增甲🌙\n新定义\n后文\n')
  assert.equal(await m.save(), true)
  assert.equal(control.disk('父亲.md'), '\uFEFF新增甲🌙\r\n新定义\r\n后文\r\n')
  assert.equal((await m.run({action: 'undo'})).success, true)
  assert.equal(control.disk('父亲.md'), '\uFEFF新增甲🌙\r\n旧定义\r\n后文\r\n')
})

test('W06 原生多段修改之间插入手改，撤销与重做都保留中间手改', async () => {
  const {control, m} = setup()
  await m.run(doc('第一行甲\n中间行\n第三行乙'))
  assert.equal((await m.run({action: 'nativeBegin', id: 'n', path: '父亲.md'})).success, true)
  control.put('父亲.md', '第一行A\n中间行\n第三行B')
  assert.equal((await m.run({action: 'nativeEnd', id: 'n'})).success, true)
  m.manual('第一行A\n手改中间行\n第三行B')
  assert.equal(await m.save(), true)
  assert.equal((await m.run({action: 'undo'})).success, true)
  assert.equal(control.disk('父亲.md'), '第一行甲\n手改中间行\n第三行乙')
  assert.equal((await m.run({action: 'redo'})).success, true)
  assert.equal(control.disk('父亲.md'), '第一行A\n手改中间行\n第三行B')
})

test('W06 原生操作期间拒绝切换文稿，结束后仍同步原稿', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  assert.equal((await m.run({action: 'nativeBegin', id: 'n', path: '父亲.md'})).success, true)
  assert.equal(await m.open('create', '另一篇.md', '另一篇'), false)
  assert.equal(m.snapshot().path, '父亲.md')
  assert.equal(m.snapshot().busy, true)
  assert.equal(control.disk('另一篇.md'), undefined)
  control.put('父亲.md', '磁盘修改')
  const end = await m.run({action: 'nativeEnd', id: 'n'})
  assert.equal(end.success, true)
  assert.equal(m.snapshot().text, '磁盘修改')
  assert.equal(m.snapshot().path, '父亲.md')
})

// ── W07 撤销与重做 ────────────────────────────────────────────────

test('W07 同轮多次写入合为一步，创建不计步，跨轮分开，整轮只保存一次', async () => {
  const {m, control} = setup()
  const path = '父亲.md'
  assert.equal((await m.run(doc('天亮\n桥边\n船来'))).canUndo, false)
  await nativeWrite(m, control, '天亮了\n桥边\n船来', 's1:1')
  await nativeWrite(m, control, '晨光微明\n桥边\n船来', 's1:1')
  m.manual('晨光微明\n我在桥边等\n船来')
  await m.save()
  await nativeWrite(m, control, '晨光微明\n我在桥边等\n渡船靠岸', 's1:1')
  await nativeWrite(m, control, '晨光微明\n我在桥边等\n渡船靠岸。', 's1:2')
  m.manual('题记\n晨光微明\n我在桥边等\n渡船靠岸。')
  const saves = () => control.calls.filter(c => c.action === 'save').length
  for (const [action, text] of [
    ['undo', '题记\n晨光微明\n我在桥边等\n渡船靠岸'],
    ['undo', '题记\n天亮\n我在桥边等\n船来'],
    ['redo', '题记\n晨光微明\n我在桥边等\n渡船靠岸'],
    ['redo', '题记\n晨光微明\n我在桥边等\n渡船靠岸。'],
  ]) {
    const count = saves()
    const result = action === 'undo' ? await m.history(action) : await m.run({action})
    assert.equal(result.success, true, result.error)
    assert.equal(saves(), count + 1)
    assert.equal(control.disk(path), text)
    assert.equal(m.snapshot().text, text)
  }
})

test('W07 手改重叠清除整轮和更早的记录，保留后续轮次及其重做', async () => {
  const {m, control} = setup()
  await m.run(doc('甲\n乙\n丙\n丁'))
  await nativeWrite(m, control, '第一行\n乙\n丙\n丁', 'a')
  await nativeWrite(m, control, '第一行\n第二行\n丙\n丁', 'b')
  await nativeWrite(m, control, '第一行\n第二行\n第三行\n丁', 'b')
  await nativeWrite(m, control, '第一行\n第二行\n第三行\n第四行', 'c')
  m.manual('第一行\n手改乙\n第三行\n第四行')
  assert.match(m.snapshot().historyNotice, /重叠/)
  assert.ok((await m.history('undo')).success)
  assert.equal(control.disk('父亲.md'), '第一行\n手改乙\n第三行\n丁')
  const blocked = await m.run({action:'undo'})
  assert.equal(blocked.success, false)
  assert.match(blocked.error, /重叠/)
  assert.equal(blocked.canUndo, false)
  assert.equal(blocked.canRedo, true)
  assert.ok((await m.run({action:'redo'})).success)
  assert.equal(control.disk('父亲.md'), '第一行\n手改乙\n第三行\n第四行')
  await m.run(doc('新稿', '新稿.md'))
  assert.equal(m.snapshot().historyNotice, '')
})

test('W07 当前轮次已与手改重叠，同轮后续写入不能单独撤销', async () => {
  const {m, control} = setup()
  await m.run(doc('开头\n结尾'))
  await nativeWrite(m, control, '晨光\n结尾', 'a')
  m.manual('手写\n结尾')
  await m.save()
  await nativeWrite(m, control, '手写\n晚霞', 'a')
  assert.equal((await m.history('undo')).success, false)
  await nativeWrite(m, control, '手写\n晚霞。', 'b')
  assert.equal((await m.history('undo')).canUndo, false)
  assert.equal(control.disk('父亲.md'), '手写\n晚霞')
})

test('W07 先核对整轮再应用，早期修改不符时不回退已匹配的后续修改', async () => {
  const {m, control} = setup()
  await m.run(doc('旧\n尾'))
  await nativeWrite(m, control, '新\n尾', 'a')
  await nativeWrite(m, control, '新\n新尾', 'a')
  m.set({text:'异\n新尾'})
  const result = await m.history('undo')
  assert.match(result.error, /整轮/)
  assert.equal(m.snapshot().text, '异\n新尾')
  assert.equal(control.disk('父亲.md'), '新\n新尾')
  assert.equal(control.calls.filter(c => c.action === 'save').length, 0)
  assert.equal(result.canUndo, false)
})

test('W07 单次写入多处增删后继续写入，保留两处独立手改并正确映射长度变化', async () => {
  const {m, control} = setup()
  await m.run(doc('晨\n桥边\n一只船停靠了\n河畔\n天色'))
  await nativeWrite(m, control, '晨光正好\n桥边\n船\n河畔\n天色微明', 'a')
  await nativeWrite(m, control, '晨光正好\n桥边\n船开了\n河畔\n天色微明', 'a')
  m.manual('晨光正好\n我在桥边\n船开了\n河畔\n天色微明')
  m.manual('晨光正好\n我在桥边\n船开了\n岸\n天色微明')
  assert.ok((await m.history('undo')).success)
  assert.equal(control.disk('父亲.md'), '晨\n我在桥边\n一只船停靠了\n岸\n天色')
  assert.ok((await m.history('redo')).success)
  assert.equal(control.disk('父亲.md'), '晨光正好\n我在桥边\n船开了\n岸\n天色微明')
})

test('W07 多步 AI 修改逐步撤销、重做，并同步到磁盘与按钮状态', async () => {
  const {control, m} = setup()
  await m.run(doc('甲\n乙\n丙'))
  await nativeWrite(m, control, '首\n乙\n丙')
  await nativeWrite(m, control, '首\n乙\n尾')
  assert.equal(control.disk('父亲.md'), '首\n乙\n尾')
  const steps = [
    ['undo', '首\n乙\n丙', true, true],
    ['undo', '甲\n乙\n丙', false, true],
    ['redo', '首\n乙\n丙', true, true],
    ['redo', '首\n乙\n尾', true, false],
  ]
  for (const [action, expected, canUndo, canRedo] of steps) {
    const result = await m.run({action})
    assert.equal(result.success, true, action)
    assert.equal(result.canUndo, canUndo, action)
    assert.equal(result.canRedo, canRedo, action)
    assert.equal(control.disk('父亲.md'), expected, action)
    assert.equal(m.snapshot().text, expected, action)
  }
  const extra = await m.run({action: 'redo'})
  assert.equal(extra.success, false)
  assert.equal(extra.error, '没有可安全恢复的修改')
})

test('W07 工具栏使用的 history 入口与对话撤销重做走同一套历史', async () => {
  const {control, m} = setup()
  m.bind({visible: () => true, reveal: () => true})
  await m.run(doc('甲'))
  await nativeWrite(m, control, '乙')
  assert.equal((await m.history('undo')).success, true)
  assert.equal(control.disk('父亲.md'), '甲')
  assert.equal(m.snapshot().canRedo, true)
  assert.equal((await m.history('redo')).success, true)
  assert.equal(control.disk('父亲.md'), '乙')
  const empty = setup()
  await empty.m.run(doc('稿'))
  const noop = await empty.m.history('undo')
  assert.equal(noop.success, false)
  assert.equal(empty.control.disk('父亲.md'), '稿')
})

test('W07 删除及后续手改的撤销重做保留两侧手改与更早历史', async () => {
  const {control, m} = setup()
  await m.run(doc('甲中乙尾'))
  await nativeWrite(m, control, '甲中乙末')
  await nativeWrite(m, control, '甲乙末')
  m.manual('甲乙末新结尾')
  m.manual('前甲乙末新结尾')
  for (const [action, expected] of [
    ['undo', '前甲中乙末新结尾'],
    ['undo', '前甲中乙尾新结尾'],
    ['redo', '前甲中乙末新结尾'],
    ['redo', '前甲乙末新结尾'],
  ]) {
    assert.equal((await m.run({action})).success, true, action)
    assert.equal(m.snapshot().text, expected, action)
    assert.equal(control.disk('父亲.md'), expected, action)
  }
  m.manual('前甲改乙末新结尾')
  assert.equal(await m.save(), true)
  assert.equal((await m.run({action: 'undo'})).success, false)
  assert.equal(control.disk('父亲.md'), '前甲改乙末新结尾')
})

test('W07 独立手改后撤销只还原 AI 范围，保留手改；重做同样保留', async () => {
  const {control, m} = setup()
  await m.run(doc('开头'))
  await nativeWrite(m, control, '开头结尾')
  assert.equal(m.snapshot().text, '开头结尾')
  m.manual('手改开头结尾')
  assert.equal(await m.save(), true)
  assert.equal((await m.run({action: 'undo'})).success, true)
  assert.equal(control.disk('父亲.md'), '手改开头')
  assert.equal((await m.run({action: 'redo'})).success, true)
  assert.equal(control.disk('父亲.md'), '手改开头结尾')
  assert.equal((await m.run({action: 'reveal', query: '结尾'})).excerpt, '结尾')
  await nativeWrite(m, control, '手改开头')
  assert.equal(m.snapshot().text, '手改开头')
  assert.equal((await m.run({action: 'undo'})).success, true)
  assert.equal(control.disk('父亲.md'), '手改开头结尾')
})

test('W07 改动同一处后不安全的历史被舍弃，不用旧稿覆盖当前手稿', async () => {
  const {control, m} = setup()
  await m.run(doc('原稿'))
  await nativeWrite(m, control, '新稿')
  m.manual('人工修改')
  assert.equal(await m.save(), true)
  const undo = await m.run({action: 'undo'})
  assert.equal(undo.success, false)
  assert.equal(undo.canUndo, false)
  assert.equal(undo.canRedo, false)
  assert.equal(m.snapshot().text, '人工修改')
  assert.equal(control.disk('父亲.md'), '人工修改')
})

test('W07 撤销后再手改会清空重做分支，重做不套用旧结果', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  await nativeWrite(m, control, 'AI稿')
  assert.equal((await m.run({action: 'undo'})).success, true)
  assert.equal(m.snapshot().canRedo, true)
  assert.equal(control.disk('父亲.md'), '原文')
  m.manual('手工稿')
  assert.equal(await m.save(), true)
  const redo = await m.run({action: 'redo'})
  assert.equal(redo.success, false)
  assert.equal(m.snapshot().canRedo, false)
  assert.equal(m.snapshot().text, '手工稿')
  assert.equal(control.disk('父亲.md'), '手工稿')
})

test('W07 最多保留最近 20 轮 AI 编辑，不能按写入次数截断', async () => {
  const {control, m} = setup()
  await m.run(doc('0'))
  for (let i = 1; i <= 21; i++) {
    await nativeWrite(m, control, '第' + i + '轮', 's1:' + i)
    await nativeWrite(m, control, String(i), 's1:' + i)
  }
  for (let i = 0; i < 20; i++) assert.equal((await m.run({action: 'undo'})).success, true, String(i))
  assert.equal(m.snapshot().text, '1')
  assert.equal(control.disk('父亲.md'), '1')
  assert.equal((await m.run({action: 'undo'})).success, false)
  for (let i = 0; i < 20; i++) assert.equal((await m.run({action: 'redo'})).success, true, String(i))
  assert.equal(m.snapshot().text, '21')
  assert.equal(control.disk('父亲.md'), '21')
})

test('W07 切换文稿会清空撤销与重做历史', async () => {
  const {control, m} = setup()
  await m.run(doc('甲'))
  await nativeWrite(m, control, '乙')
  await m.run({action: 'undo'})
  assert.equal(m.snapshot().canRedo, true)
  await m.run({action: 'create', path: '另一篇.md', text: '另一篇'})
  await m.run({action: 'open', path: '父亲.md'})
  assert.equal(m.snapshot().text, '甲')
  assert.equal(m.snapshot().canUndo, false)
  assert.equal(m.snapshot().canRedo, false)
  assert.equal((await m.run({action: 'undo'})).success, false)
  assert.equal((await m.run({action: 'redo'})).success, false)
  assert.equal(control.disk('父亲.md'), '甲')
})

test('W07 外部更新与刷新会清空编辑历史，不把旧操作应用到新内容', async () => {
  const {control, m} = setup()
  await m.run(doc('甲'))
  await nativeWrite(m, control, '乙')
  control.put('父亲.md', '外部更新')
  assert.equal(await m.refresh(), true)
  assert.equal(m.snapshot().text, '外部更新')
  assert.equal(m.snapshot().canUndo, false)
  assert.equal(m.snapshot().canRedo, false)
  const undo = await m.run({action: 'undo'})
  assert.equal(undo.success, false)
  assert.equal(control.disk('父亲.md'), '外部更新')

  const opened = setup()
  await opened.m.run(doc('甲'))
  await nativeWrite(opened.m, opened.control, '乙')
  opened.control.put('父亲.md', '外部第二稿')
  const result = await opened.m.run({action: 'open', path: '父亲.md'})
  assert.equal(result.success, true)
  assert.equal(opened.m.snapshot().text, '外部第二稿')
  assert.equal(opened.m.snapshot().canUndo, false)
  assert.equal((await opened.m.run({action: 'undo'})).success, false)
  assert.equal(opened.control.disk('父亲.md'), '外部第二稿')
})

// ── W08 换稿、另存与收起 ──────────────────────────────────────────

test('W08 连续新建三篇后切回旧稿，右侧正文与磁盘一致，旧稿各自保留', async () => {
  const workspace = createWorkspace()
  const m = workspace.createEditor('s1')
  const shown = []
  const show = () => m.bind({visible: () => true, reveal: state => {shown.push([state.path, state.text]); return true}})
  const drafts = ['rain', 'wind', 'snow'].map(name => [name + '.md', '# ' + name])
  for (const [path, text] of drafts) {
    const result = await m.run({action: 'create', path, text}, show)
    assert.equal(result.success, true, path)
    assert.equal(result.visible, true, path)
    assert.equal(result.saved, true, path)
    assert.equal(result.path, path)
  }
  assert.equal((await m.run({action: 'create', path: 'rain.md', text: 'collision'}, show)).success, false)
  assert.ok((await m.run({action: 'open', path: 'rain.md'}, show)).success)
  assert.deepEqual(shown, [...drafts, drafts[0]])
  assert.deepEqual([...workspace.control.files.keys()], drafts.map(([path]) => path))
  assert.equal(workspace.control.disk('rain.md'), '# rain')
})

test('W08 手动切稿后旧目标与迟到的关闭请求失效，不会误写新稿或隐藏新视图', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  const expected = m.epoch()
  assert.equal(await m.open('create', '另一篇.md', '另一篇'), true)
  let hidden = 0
  const begin = await m.run({action: 'nativeBegin', id: 'late', path: '父亲.md', epoch: expected}, null, expected)
  assert.equal(begin.success, false)
  assert.match(begin.error, /关闭或切换|已切换/)
  const close = await m.run({action: 'close'}, null, expected, async () => {hidden++})
  assert.equal(close.success, false)
  assert.equal(hidden, 0)
  assert.equal(control.disk('另一篇.md'), '另一篇')
  assert.equal(control.disk('父亲.md'), '原文')
})

test('W08 延迟的打开结果在手动关闭后不会把旧视图抢回来', async () => {
  const {control, m, workspace} = setup()
  await m.run(doc('原文'))
  control.put('夜.md', '夜景')
  let release
  control.readGate = new Promise(resolve => {release = resolve})
  let reopened = 0
  const opening = m.open('read', '夜.md')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(m.snapshot().busy, true)
  await m.close(() => {reopened++})
  assert.equal(m.snapshot().path, '父亲.md')
  assert.equal(workspace.sessionStorageFor('s1').get('dsh-writing:v2:hidden:s1'), '1')
  release()
  control.readGate = null
  assert.equal(await opening, false)
  assert.equal(m.snapshot().path, '父亲.md')
  assert.equal(m.snapshot().text, '原文')
  assert.equal(m.snapshot().busy, false)
  assert.equal(m.snapshot().error, true)
  assert.match(m.snapshot().status, /文稿已关闭或切换/)
  assert.equal(reopened, 0)
})

test('W08 手稿未保存时切换文稿失败，保留当前正文、草稿和视图', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  control.put('夜.md', '夜景')
  m.manual('未保存手稿')
  control.failSaves = () => '磁盘写入失败'
  const result = await m.run({action: 'open', path: '夜.md'})
  assert.equal(result.success, false)
  assert.equal(result.error, '磁盘写入失败')
  assert.equal(result.path, '父亲.md')
  assert.equal(m.snapshot().path, '父亲.md')
  assert.equal(m.snapshot().text, '未保存手稿')
  assert.equal(m.snapshot().dirty, true)
  assert.equal(control.disk('父亲.md'), '原文')
  assert.equal(control.disk('夜.md'), '夜景')
  assert.ok(control.drafts().some(draft => draft.text === '未保存手稿'))
  assert.equal(control.calls.filter(call => call.action === 'read').length, 0)
})

test('W08 另存副本以当前正文创建并打开副本，原件不变；重开原件再切稿不写回', async () => {
  const workspace = createWorkspace({files: {'A.txt': '原文', 'B.txt': '另一篇'}})
  const m = workspace.createEditor('a')
  assert.equal(await m.open('read', 'A.txt'), true)
  m.manual('副本正文')
  assert.equal(await m.open('copy', 'copy.txt'), true)
  assert.equal(workspace.control.disk('copy.txt'), '副本正文')
  assert.equal(workspace.control.disk('A.txt'), '原文')
  assert.equal(m.snapshot().path, 'copy.txt')
  assert.equal(m.snapshot().dirty, false)
  assert.equal(m.snapshot().status, '已保存')
  assert.equal(await m.open('read', 'A.txt'), true)
  assert.equal(m.snapshot().text, '原文')
  assert.equal(await m.open('read', 'B.txt'), true)
  assert.equal(m.snapshot().text, '另一篇')
  assert.equal(workspace.control.disk('A.txt'), '原文')
})

test('W08 另存使用用户提供的副本路径，冲突时不覆盖原件或副本', async () => {
  const workspace = createWorkspace({files: {'原稿.md': '正式原稿', '已有.md': '已有文件'}})
  const m = workspace.createEditor('s1')
  assert.equal(await m.open('read', '原稿.md'), true)
  m.manual('最新输入')
  assert.equal(await m.open('copy', '用户命名.md'), true)
  assert.equal(workspace.control.disk('原稿.md'), '正式原稿')
  assert.equal(workspace.control.disk('用户命名.md'), '最新输入')
  assert.equal(m.snapshot().path, '用户命名.md')
  assert.equal(m.snapshot().dirty, false)
  assert.equal(await m.open('copy', '已有.md'), false)
  assert.match(m.snapshot().status, /exists|已存在|重名/i)
  assert.equal(workspace.control.disk('已有.md'), '已有文件')
  assert.equal(workspace.control.disk('用户命名.md'), '最新输入')
})

test('W08 另存失败保留当前正文、草稿和视图', async () => {
  const workspace=createWorkspace({files: {'原稿.md': '正式原稿', '已有.md': '已有文件'}})
  const m=workspace.createEditor('s1')
  assert.equal(await m.open('read', '原稿.md'), true)
  m.manual('尚未保存的本地正文')
  m.flushStash()
  assert.equal(await m.open('copy', '已有.md'), false)
  assert.equal(m.snapshot().path, '原稿.md')
  assert.equal(m.snapshot().text, '尚未保存的本地正文')
  assert.equal(m.snapshot().dirty, true)
  assert.equal(m.snapshot().error, true)
  assert.match(m.snapshot().status, /已存在|version|版本/i)
  assert.equal(workspace.control.disk('原稿.md'), '正式原稿')
  assert.equal(workspace.control.disk('已有.md'), '已有文件')
  assert.ok(workspace.control.drafts().some(draft=>draft.text==='尚未保存的本地正文'))
})

test('W08 另存冲突后关闭成功不保留旧错误', async () => {
  const workspace = createWorkspace({files: {'原稿.md': '正式原稿', '已有.md': '已有文件'}})
  const m = workspace.createEditor('s1')
  assert.equal(await m.open('read', '原稿.md'), true)
  assert.equal(await m.open('copy', '已有.md'), false)
  assert.equal(m.snapshot().error, true)
  let hidden = 0
  const closed = await m.run({action: 'close'}, null, m.epoch(), async () => { hidden++ })
  assert.equal(closed.success, true)
  assert.equal(closed.closed, true)
  assert.equal(closed.error, false)
  assert.equal(closed.status, '已保存')
  assert.equal(hidden, 1)
})

test('W08 执行另存后即使创建耗时超过自动保存期限也只写副本', async () => {
  const workspace = createWorkspace({files: {'原稿.txt': '原文'}})
  const m = workspace.createEditor('s1')
  assert.equal(await m.open('read', '原稿.txt'), true)
  const gate=Promise.withResolvers()
  workspace.control.createGate=gate.promise
  m.manual('另存时的正文')
  const copying=m.run({action: 'copy', path: '副本.txt'})
  try {
    await new Promise(resolve=>setImmediate(resolve))
    assert.ok(workspace.control.calls.some(call=>call.action==='create' && call.path==='副本.txt'))
    await sleep(650)
    assert.equal(workspace.control.calls.some(call=>call.action==='save'), false)
    assert.equal(workspace.control.disk('原稿.txt'), '原文')
  } finally {gate.resolve()}
  const result=await copying
  assert.equal(result.success, true, result.error)
  assert.equal(workspace.control.disk('原稿.txt'), '原文')
  assert.equal(workspace.control.disk('副本.txt'), '另存时的正文')
  assert.equal(m.snapshot().path, '副本.txt')
  assert.equal(m.snapshot().version, workspace.control.version('副本.txt'))
  assert.equal(m.snapshot().dirty, false)
})

test('W08 手动关闭先保存；保存失败或组词未完成时重新展开并保留草稿，成功后隐藏', async () => {
  const {control, m, workspace} = setup()
  await m.run(doc('原文'))
  let reopened = 0
  const reopen = () => {reopened++}
  m.manual('新稿')
  control.failSaves = () => '磁盘写入失败'
  await m.close(reopen)
  assert.equal(reopened, 1)
  assert.equal(m.snapshot().dirty, true)
  assert.equal(m.snapshot().status, '磁盘写入失败')
  assert.equal(control.disk('父亲.md'), '原文')
  assert.ok(control.drafts().some(draft => draft.text === '新稿'))

  control.failSaves = null
  m.set({composing: true})
  await m.close(reopen)
  assert.equal(reopened, 2)
  assert.equal(m.snapshot().text, '新稿')
  assert.equal(control.disk('父亲.md'), '原文')
  assert.match(m.snapshot().status, /输入法/)

  m.bind(null)
  m.bind({visible: () => true})
  assert.equal(m.snapshot().composing, false)
  assert.equal(m.snapshot().dirty, true)
  const beforeClose = m.epoch()
  await m.close(reopen)
  assert.equal(reopened, 2)
  assert.equal(control.disk('父亲.md'), '新稿')
  assert.equal(m.snapshot().dirty, false)
  assert.equal(workspace.sessionStorageFor('s1').get('dsh-writing:v2:hidden:s1'), '1')
  const late = await m.run({action: 'reveal', paragraph: 1}, null, beforeClose)
  assert.equal(late.success, false)
  assert.match(late.error, /关闭或切换/)
})

test('W08 对话关闭保存成功后隐藏并记下标记；组词未完成时等完成后再关闭', async () => {
  const first = setup()
  await first.m.run(doc('原文'))
  first.m.manual('手改')
  let hidden = 0
  const closed = await first.m.run({action: 'close'}, null, first.m.epoch(), async () => {hidden++})
  assert.equal(closed.success, true)
  assert.equal(closed.closed, true)
  assert.equal(hidden, 1)
  assert.equal(first.control.disk('父亲.md'), '手改')
  assert.equal(first.workspace.sessionStorageFor('s1').get('dsh-writing:v2:hidden:s1'), '1')

  const second = setup()
  await second.m.run(doc('原文'))
  second.m.set({composing: true})
  second.m.manual('原文改')
  let hides = 0
  let done = false
  const closing = second.m.run({action: 'close'}, null, second.m.epoch(), async () => {hides++}).then(result => {done = true; return result})
  await sleep(30)
  assert.equal(done, false)
  assert.equal(hides, 0)
  assert.equal(second.control.disk('父亲.md'), '原文')
  second.m.set({composing: false})
  const result = await closing
  assert.equal(result.success, true)
  assert.equal(result.closed, true)
  assert.equal(hides, 1)
  assert.equal(second.control.disk('父亲.md'), '原文改')
})

test('W08 对话关闭保存失败时不隐藏视图，草稿可继续取回', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  m.manual('新稿')
  control.failSaves = () => '磁盘写入失败'
  let hidden = 0
  const result = await m.run({action: 'close'}, null, m.epoch(), async () => {hidden++})
  assert.equal(result.success, false)
  assert.equal(result.saved, false)
  assert.equal(result.error, '磁盘写入失败')
  assert.equal(hidden, 0)
  assert.equal(m.snapshot().text, '新稿')
  assert.equal(m.snapshot().dirty, true)
  assert.equal(control.disk('父亲.md'), '原文')
  assert.ok(control.drafts().some(draft => draft.text === '新稿'))
})

test('W08 写入成功但展示失败时分别报告已保存和未完成展示，重试 open 不重复创建', async () => {
  const {control, m} = setup()
  m.bind({visible: () => true, reveal: () => false})
  const result = await m.run(createText('正文'), () => {})
  assert.equal(result.saved, true)
  assert.equal(result.success, false)
  assert.match(result.error, /未确认展示|重新打开|open/)
  assert.equal(control.files.size, 1)
  assert.equal(control.disk('父亲.md'), '正文')
  m.bind({visible: () => true, reveal: () => true})
  const reopened = await m.run({action: 'open', path: '父亲.md'}, () => {})
  assert.equal(reopened.success, true)
  assert.equal(reopened.saved, true)
  assert.equal(control.files.size, 1)
  assert.equal(control.disk('父亲.md'), '正文')
  assert.equal(control.calls.filter(call => call.action === 'create').length, 1)
  assert.equal(control.calls.filter(call => call.action === 'read').length, 1)
})

test('W08 已保存但宿主展开抛错时报告展示失败，重试 open 只重新读取', async () => {
  const {control, m} = setup()
  const failed = await m.run(createText('正文'), () => {throw Error('侧栏展开失败')})
  assert.equal(failed.saved, true)
  assert.equal(failed.success, false)
  assert.match(failed.error, /侧栏展开失败/)
  assert.equal(control.files.size, 1)
  assert.equal(control.disk('父亲.md'), '正文')
  let shows=0, confirms=0
  m.bind({visible: () => shows>0, reveal: () => ++confirms>0})
  const before=control.calls.length
  const retried = await m.run({action: 'open', path: '父亲.md'},()=>shows++)
  assert.deepEqual([shows,confirms],[1,1])
  assert.deepEqual(control.calls.slice(before).map(c=>c.action),['read'])
  assert.equal(retried.success, true)
  assert.equal(retried.saved, true)
  assert.equal(retried.visible, true)
  assert.equal(control.files.size, 1)
  assert.equal(control.disk('父亲.md'), '正文')
  assert.equal(control.calls.filter(call => call.action === 'create').length, 1)
  assert.equal(control.calls.filter(call => call.action === 'read').length, 1)
})

test('W08 restore 优先恢复本会话上次文稿，没有记录时退回最后一次成功的写作操作', async () => {
  const bySession = createWorkspace({files: {'甲.md': '甲文'}})
  bySession.sessionStorageFor('s1').set('dsh-writing:v2:path:s1', '甲.md')
  const a = bySession.createEditor('s1')
  assert.equal(await a.restore(), true)
  assert.equal(a.snapshot().path, '甲.md')
  assert.equal(a.snapshot().text, '甲文')

  const byLast = createWorkspace({files: {'夜.md': '夜景正文'}, lastPath: '夜.md'})
  const b = byLast.createEditor('s1')
  assert.equal(await b.restore(), true)
  assert.equal(b.snapshot().path, '夜.md')
  assert.equal(b.snapshot().text, '夜景正文')
  assert.deepEqual(byLast.control.calls.map(call => call.action), ['last', 'read'])

  const hidden = createWorkspace({files: {'甲.md': '甲文'}, lastPath: '甲.md'})
  hidden.sessionStorageFor('s1').set('dsh-writing:v2:hidden:s1', '1')
  const closed = hidden.createEditor('s1')
  assert.equal(await closed.restore(), undefined)
  assert.equal(closed.snapshot().path, '')
  assert.equal(hidden.control.calls.length, 0)

  const offline = createWorkspace({files: {'夜.md': '夜景正文'}, lastPath: '夜.md'})
  offline.control.offline = true
  const failed = offline.createEditor('s1')
  assert.equal(await failed.restore(), false)
  assert.equal(failed.snapshot().path, '')
  assert.equal(failed.snapshot().error, true)
  assert.match(failed.snapshot().status, /未能读取上次文稿/)
})

// ── W09 保存与草稿恢复 ────────────────────────────────────────────

test('W09 停笔约 600 毫秒后自动保存，保存成功后清除本地暂存', async t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const tick = async ms => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  const {control, m} = setup()
  await m.run(doc('原文'))
  m.manual('新稿')
  assert.equal(control.disk('父亲.md'), '原文')
  assert.equal(m.snapshot().dirty, true)
  assert.equal(m.snapshot().status, '未保存')
  await tick(100)
  assert.equal(control.disk('父亲.md'), '原文')
  await tick(650)
  assert.equal(control.disk('父亲.md'), '新稿')
  assert.equal(m.snapshot().dirty, false)
  assert.equal(m.snapshot().status, '已保存')
  assert.equal(control.drafts().length, 0)
  assert.deepEqual(control.calls.map(call => call.action), ['create', 'save'])
})

test('W09 同一会话唯一且版本未变的暂存自动恢复并标为未保存，保存后覆盖正式文件', async () => {
  const workspace = createWorkspace()
  const first = workspace.createEditor('s1')
  await first.run(doc('原文'))
  await stashOf(workspace, first, '暂存稿')
  assert.equal(first.snapshot().status, '连接失败，请检查文稿保存状态')
  const drafts = workspace.control.drafts()
  assert.equal(drafts.length, 1)
  assert.equal(drafts[0].text, '暂存稿')
  assert.equal(drafts[0].sessionId, 's1')
  assert.equal(drafts[0].version, workspace.control.version('父亲.md'))
  assert.equal(workspace.control.disk('父亲.md'), '原文')

  const second = workspace.createEditor('s1')
  assert.equal(await second.open('read', '父亲.md'), true)
  assert.equal(second.snapshot().text, '暂存稿')
  assert.equal(second.snapshot().dirty, true)
  assert.equal(second.snapshot().status, '已恢复草稿，尚未保存')
  assert.equal(second.snapshot().recoveryConflict, null)
  assert.equal(workspace.control.disk('父亲.md'), '原文')
  assert.equal(await second.save(), true)
  assert.equal(workspace.control.disk('父亲.md'), '暂存稿')
  assert.equal(second.snapshot().dirty, false)
  assert.equal(workspace.control.drafts().length, 0)
})

test('W09 其他会话的暂存不自动恢复，保留正式文件并交给用户选择', async () => {
  const workspace = createWorkspace()
  const first = workspace.createEditor('s1')
  await first.run(doc('原文'))
  await stashOf(workspace, first, '暂存稿')
  const other = workspace.createEditor('s2')
  assert.equal(await other.open('read', '父亲.md'), true)
  assert.equal(other.snapshot().text, '原文')
  assert.equal(other.snapshot().dirty, false)
  assert.equal(other.snapshot().status, '发现本地暂存，已保留正式文件')
  assert.equal(other.snapshot().recoveryConflict.text, '暂存稿')
  assert.equal(other.snapshot().drafts.length, 1)
  assert.equal(workspace.control.disk('父亲.md'), '原文')
})

test('W09 同一会话多份候选暂存不自动恢复，丢弃当前候选后另一份仍保留', async () => {
  const workspace = createWorkspace()
  const a = workspace.createEditor('s1')
  const b = workspace.createEditor('s1')
  await a.run(doc('原文'))
  assert.equal(await b.open('read', '父亲.md'), true)
  await stashOf(workspace, a, '甲稿')
  await stashOf(workspace, b, '乙稿')
  assert.equal(workspace.control.disk('父亲.md'), '原文')
  assert.deepEqual(new Set(workspace.control.drafts().map(draft => draft.text)), new Set(['甲稿', '乙稿']))
  const c = workspace.createEditor('s1')
  assert.equal(await c.open('read', '父亲.md'), true)
  assert.equal(c.snapshot().text, '原文')
  assert.equal(c.snapshot().dirty, false)
  assert.equal(c.snapshot().drafts.length, 2)
  assert.ok(['甲稿', '乙稿'].includes(c.snapshot().recoveryConflict.text))
  assert.equal(workspace.control.disk('父亲.md'), '原文')
  const current = c.snapshot().recoveryConflict
  const remaining = c.snapshot().drafts.find(draft => draft.key !== current.key)
  c.discardStash()
  assert.equal(c.snapshot().recoveryConflict.key, remaining.key)
  assert.equal(c.snapshot().drafts.length, 1)
  assert.equal(workspace.control.drafts().length, 1)
  assert.equal(workspace.control.drafts()[0].text, remaining.text)
  assert.equal(workspace.control.disk('父亲.md'), '原文')
  c.discardStash()
  assert.equal(c.snapshot().recoveryConflict, null)
  assert.equal(c.snapshot().drafts.length, 0)
  assert.equal(workspace.control.drafts().length, 0)
  assert.equal(c.snapshot().status, '已丢弃本地暂存')
  assert.equal(workspace.control.disk('父亲.md'), '原文')
})

test('W09 当前手稿未保存时不开暂存恢复，另存暂存失败保留候选', async t => {
  t.mock.timers.enable({apis: ['setTimeout']})
  const workspace = createWorkspace()
  const first = workspace.createEditor('s1')
  await first.run(doc('原文'))
  await stashOf(workspace, first, '暂存稿')
  workspace.control.put('父亲.md', '外部更新')
  const m = workspace.createEditor('s1')
  assert.equal(await m.open('read', '父亲.md'), true)
  m.manual('当前手稿')
  m.flushStash()
  assert.equal(await m.recoverStash(true), false)
  assert.equal(m.snapshot().status, '请先保存当前修改')
  assert.equal(await m.recoverStash(false), false)
  assert.equal(workspace.control.disk('父亲.md'), '外部更新')
  assert.ok(workspace.control.drafts().some(draft => draft.text === '暂存稿'))
  assert.equal(m.snapshot().text, '当前手稿')

  const copyWorkspace = createWorkspace()
  const writer = copyWorkspace.createEditor('s1')
  await writer.run(doc('原文'))
  await stashOf(copyWorkspace, writer, '待另存暂存')
  copyWorkspace.control.put('父亲.md', '外部更新')
  const copier = copyWorkspace.createEditor('s1')
  assert.equal(await copier.open('read', '父亲.md'), true)
  copyWorkspace.control.failCreates = () => '副本创建失败'
  assert.equal(await copier.recoverStash(true), false)
  assert.equal(copier.snapshot().status, '副本创建失败')
  assert.equal(copier.snapshot().error, true)
  assert.equal(copier.snapshot().path, '父亲.md')
  assert.equal(copier.snapshot().recoveryConflict.text, '待另存暂存')
  assert.equal(copyWorkspace.control.disk('父亲.md'), '外部更新')
  assert.equal(copyWorkspace.control.drafts().length, 1)
})

test('W09 正式文件版本变化后的旧暂存不自动恢复，三种处理都保留原件', async () => {
  for (const choice of ['copy', 'discard', 'restore']) {
    const workspace = createWorkspace()
    const first = workspace.createEditor('s1')
    await first.run(doc('原文'))
    await stashOf(workspace, first, '暂存稿')
    workspace.control.put('父亲.md', '外部更新')
    const m = workspace.createEditor('s1')
    assert.equal(await m.open('read', '父亲.md'), true)
    assert.equal(m.snapshot().text, '外部更新', choice)
    assert.equal(m.snapshot().dirty, false, choice)
    assert.equal(m.snapshot().recoveryConflict.text, '暂存稿', choice)
    assert.equal(m.snapshot().status, '发现本地暂存，已保留正式文件', choice)
    if (choice === 'discard') {
      m.discardStash()
      assert.equal(m.snapshot().recoveryConflict, null)
      assert.equal(m.snapshot().drafts.length, 0)
      assert.equal(m.snapshot().text, '外部更新')
      assert.equal(workspace.control.drafts().length, 0)
    } else {
      assert.equal(await m.recoverStash(choice === 'copy'), true)
      if (choice === 'copy') {
        assert.notEqual(m.snapshot().path, '父亲.md')
        assert.equal(workspace.control.disk(m.snapshot().path), '暂存稿')
        assert.ok(m.snapshot().version)
        assert.equal(m.snapshot().version, workspace.control.version(m.snapshot().path))
        const reopened = workspace.createEditor('copy-reader')
        assert.ok(await reopened.open('read',m.snapshot().path))
        assert.equal(reopened.snapshot().text,'暂存稿')
        assert.equal(m.snapshot().text, '暂存稿')
        assert.equal(m.snapshot().dirty, false)
      } else {
        assert.equal(m.snapshot().path, '父亲.md')
        assert.equal(m.snapshot().text, '暂存稿')
        assert.equal(m.snapshot().dirty, true)
        assert.equal(m.snapshot().status, '已恢复本地暂存，保存后将覆盖现有文件')
        assert.equal(workspace.control.disk('父亲.md'), '外部更新')
        assert.equal(await m.save(), true)
        assert.equal(workspace.control.disk('父亲.md'), '暂存稿')
      }
    }
    assert.equal(workspace.control.disk('父亲.md'), choice === 'restore' ? '暂存稿' : '外部更新', choice)
    assert.equal(workspace.control.drafts().length, 0, choice)
  }
})

test('W09 保存进行中又有新输入时保留更新草稿，不丢最新稿', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  let release
  control.saveGate = new Promise(resolve => {release = resolve})
  m.manual('第一稿')
  const saving = m.save()
  m.manual('第二稿')
  release()
  assert.equal(await saving, true)
  control.saveGate = null
  assert.equal(control.disk('父亲.md'), '第一稿')
  assert.equal(m.snapshot().dirty, true)
  assert.equal(m.snapshot().status, '未保存')
  assert.equal(m.snapshot().text, '第二稿')
  const drafts = control.drafts()
  assert.equal(drafts.length, 1)
  assert.equal(drafts[0].text, '第二稿')
  assert.equal(drafts[0].version, control.version('父亲.md'))
  assert.equal(await m.save(), true)
  assert.equal(control.disk('父亲.md'), '第二稿')
  assert.equal(m.snapshot().dirty, false)
  assert.equal(control.drafts().length, 0)
})

test('W09 一个窗口保存成功不会清掉另一个窗口尚未保存的暂存', async () => {
  const workspace = createWorkspace()
  const a = workspace.createEditor('s1')
  const b = workspace.createEditor('s2')
  await a.run(doc('原文'))
  assert.equal(await b.open('read', '父亲.md'), true)
  a.manual('甲稿')
  workspace.control.offline = true
  assert.equal(await a.save(), false)
  workspace.control.offline = false
  b.manual('乙稿')
  assert.equal(await b.save(), true)
  assert.equal(workspace.control.disk('父亲.md'), '乙稿')
  assert.equal(a.snapshot().dirty, true)
  assert.ok(workspace.control.drafts().some(draft => draft.sessionId === 's1' && draft.text === '甲稿'))
  assert.equal(await a.save(), false)
  assert.match(a.snapshot().status, /版本已变化|未覆盖/)
  assert.equal(workspace.control.disk('父亲.md'), '乙稿')
  assert.ok(workspace.control.drafts().some(draft => draft.sessionId === 's1' && draft.text === '甲稿'))
  assert.equal(workspace.control.drafts().some(draft => draft.sessionId === 's2'), false)
})

test('W09 刷新失败保留当前内容；有未保存手改时不被外部版本覆盖', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  control.put('父亲.md', '外部更新')
  control.offline = true
  assert.equal(await m.refresh(), false)
  assert.equal(m.snapshot().text, '原文')
  assert.equal(m.snapshot().dirty, false)
  assert.equal(m.snapshot().error, true)
  assert.equal(m.snapshot().status, '未能同步，已保留当前内容')
  control.offline = false
  m.manual('本地未保存')
  assert.equal(await m.refresh(), undefined)
  assert.equal(m.snapshot().text, '本地未保存')
  assert.equal(m.snapshot().dirty, true)
  assert.equal(await m.save(), false)
  assert.match(m.snapshot().status, /版本已变化|未覆盖/)
  assert.equal(control.disk('父亲.md'), '外部更新')
  assert.ok(control.drafts().some(draft => draft.text === '本地未保存'))
})

test('W09 不同工作区的同路径暂存互不串用', async () => {
  const storage = new Map()
  const first = createWorkspace({workspace: '/a', storage})
  const a = first.createEditor('s1')
  await a.run(doc('原文'))
  await stashOf(first, a, '甲工作区暂存')
  assert.equal(storage.size, 1)

  const other = createWorkspace({workspace: '/b', storage, files: {'父亲.md': '另一个工作区的正文'}})
  const b = other.createEditor('s1')
  assert.equal(await b.open('read', '父亲.md'), true)
  assert.equal(b.snapshot().text, '另一个工作区的正文')
  assert.equal(b.snapshot().recoveryConflict, null)
  assert.equal(b.snapshot().drafts.length, 0)
  assert.equal(storage.size, 1, '原工作区的暂存仍保留')

  const back = first.createEditor('s1')
  assert.equal(await back.open('read', '父亲.md'), true)
  assert.equal(back.snapshot().text, '甲工作区暂存')
  assert.equal(back.snapshot().dirty, true)
})

test('W09 浏览器本地存储不可用时仍可编辑保存并提示，恢复后提示消失', async () => {
  const workspace = createWorkspace()
  workspace.control.brokenStorage = true
  const m = workspace.createEditor('s1')
  assert.equal((await m.run(doc('原文'))).success, true)
  m.manual('新稿')
  assert.equal(await m.save(), true)
  assert.equal(workspace.control.disk('父亲.md'), '新稿')
  assert.equal(m.snapshot().dirty, false)
  assert.equal(m.snapshot().status, '已保存')
  assert.equal(m.snapshot().stashUnavailable, true)
  assert.equal(workspace.control.storage.size, 0)
  workspace.control.brokenStorage = false
  m.manual('再改')
  assert.equal(await m.save(), true)
  assert.equal(workspace.control.disk('父亲.md'), '再改')
  assert.equal(m.snapshot().stashUnavailable, false)
})

test('W09 保存保留原文件的 BOM、CRLF 与 emoji', async () => {
  const workspace = createWorkspace({files: {'父亲.md': '\uFEFF甲🌙\r\n乙\r\n'}})
  const m = workspace.createEditor('s1')
  assert.equal(await m.open('read', '父亲.md'), true)
  assert.equal(m.snapshot().text, '甲🌙\n乙\n')
  assert.equal(m.snapshot().bom, '\uFEFF')
  assert.equal(m.snapshot().eol, '\r\n')
  m.manual('甲🌙\n丙\n')
  assert.equal(await m.save(), true)
  assert.equal(workspace.control.disk('父亲.md'), '\uFEFF甲🌙\r\n丙\r\n')
})

test('W10 保存失败保留可继续处理的输入与错误提示，重试成功后转已保存', async () => {
  const {control, m} = setup()
  await m.run(doc('原文'))
  m.manual('新稿')
  control.failSaves = () => '磁盘已满'
  assert.equal(await m.save(), false)
  assert.equal(m.snapshot().status, '磁盘已满')
  assert.equal(m.snapshot().error, true)
  assert.equal(m.snapshot().dirty, true)
  assert.equal(m.snapshot().text, '新稿')
  assert.equal(control.disk('父亲.md'), '原文')
  m.manual('新稿继续编辑')
  assert.equal(m.snapshot().text, '新稿继续编辑')
  assert.equal(m.snapshot().error, true)
  assert.equal(m.snapshot().status, '磁盘已满')
  control.failSaves = null
  assert.equal(await m.save(), true)
  assert.equal(m.snapshot().status, '已保存')
  assert.equal(m.snapshot().error, false)
  assert.equal(m.snapshot().dirty, false)
  assert.equal(control.disk('父亲.md'), '新稿继续编辑')
})

test('W10 撤销原生改稿时保存失败，保留正文、草稿和重做历史，重试保存后成功', async () => {
  const {control, m} = setup()
  await m.run(doc('新稿'))
  await nativeWrite(m, control, '原文')
  control.failSaves = () => '磁盘已满'
  const result = await m.run({action: 'undo'})
  assert.equal(result.success, false)
  assert.equal(result.error, '磁盘已满')
  assert.equal(result.saved, false)
  assert.equal(result.characters, 2)
  assert.equal(result.canRedo, true)
  assert.equal(m.snapshot().text, '新稿')
  assert.equal(m.snapshot().dirty, true)
  assert.equal(m.snapshot().error, true)
  assert.equal(control.disk('父亲.md'), '原文')
  assert.ok(control.drafts().some(draft => draft.text === '新稿'))

  control.failSaves = null
  assert.equal(await m.save(), true)
  assert.equal(control.disk('父亲.md'), '新稿')
  assert.equal(m.snapshot().status, '已保存')
  assert.equal(m.snapshot().dirty, false)
  assert.equal(m.snapshot().error, false)
  assert.equal(control.drafts().length, 0)
  assert.equal((await m.run({action: 'redo'})).success, true)
  assert.equal(control.disk('父亲.md'), '原文')
  assert.equal((await m.run({action: 'undo'})).success, true)
  assert.equal(control.disk('父亲.md'), '新稿')
})
