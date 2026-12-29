// L1 界面行为：用最小 React 假实现渲染 client.js 注册的真实面板组件，
// 核对可访问名称、禁用状态、底部状态以及窄栏隐藏标签的样式输出。
// 实际主题、浮层位置与窄栏视觉仍以隔离宿主里的界面验收为准。
import test from 'node:test'
import assert from 'node:assert/strict'
import {manualKeys} from './markdown/editor.mjs'
import {createClient} from './client.js'
import {createWorkspace, nativeWrite} from './tests/helpers/client-harness.mjs'

function mount(sessionId = 's1', primitives) {
  const workspace = createWorkspace()
  const m = workspace.createEditor(sessionId)
  const hostTabs=[], slots = new Map(), tabs = [], closeHandlers = [], opened = []
  const ctx = {
    effect(setup) { setup() },
    on() {},
    slots: {
      inject(_name, setup) { return setup() },
      register(meta, component) { slots.set(meta.name, component); return () => {} },
    },
    sidebarRightTabs: {register(def) { tabs.push(def); return () => {}}},
    sidebarRight: {
      registerCloseHandler(kind, handler) { closeHandlers.push({kind, handler}); return () => {}},
      openTabIn(sid, kind) { opened.push({sid, kind}) },
      tabsIn() { return hostTabs },
      closeIn() { return Promise.resolve() },
    },
  }
  // Run Body's layout effects before expanding children (no CodeMirror DOM).
  const refs = [], deps = [], layoutCleanups = []
  let index=0, effects, capture=false
  const cleanups=[]
  const react = {
    createElement(type, props, ...children) {
      return {type, props: {...(props ?? {}), children}}
    },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
    useState(initial) {
      const i=index++
      if(!(i in refs))refs[i]=typeof initial==='function'?initial():initial
      return [refs[i], value=>{refs[i]=value}]
    },
    useRef(initial) { return refs[index++] ??= {current: initial} },
    useLayoutEffect(setup, next) {
      const i = index++
      if (!deps[i] || next.some((value, j) => value !== deps[i][j])) effects.push(()=>{
        layoutCleanups[i]?.()
        layoutCleanups[i]=setup()
      })
      deps[i] = next
    },
    useEffect(setup) { if(capture)cleanups.push(setup()) },
  }
  const window = new EventTarget()
  createClient(name => {
    if (primitives && name === '@deepseek-ai/dsh-client-ui-primitives/client') return primitives
    assert.equal(name, 'react')
    return react
  }, () => m, window).apply(ctx)
  const Body = slots.get('sidebar.right.pane.tab')
  assert.equal(typeof Body, 'function')
  const inputActions = {insertQuote() { return true }}
  function render() {
    index = 0
    effects = []
    const body = Body({sessionId, inputActions})
    for (const setup of effects) setup()
    return expand(body)
  }
  return {m, window, workspace, slots, tabs, hostTabs, closeHandlers, opened, render, start(){
    capture=true
    slots.get('conversation.session.header.actions')({sessionId,useSessionStatus:()=>true})
    return ()=>cleanups.forEach(f=>f?.())
  }}
}

function expand(node) {
  if (Array.isArray(node)) return node.flatMap(expand)
  if (node == null || typeof node === 'boolean') return []
  if (typeof node !== 'object') return [String(node)]
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return [{tag: node.type, props: node.props, children: expand(node.props.children ?? [])}]
}

function elements(nodes, predicate, found = []) {
  for (const node of nodes) {
    if (typeof node === 'string') continue
    if (predicate(node)) found.push(node)
    elements(node.children, predicate, found)
  }
  return found
}

const byTag = (nodes, tag) => elements(nodes, node => node.tag === tag)
const button = (nodes, label) => elements(nodes, node => node.tag === 'button' && node.props['aria-label'] === label)[0]
const text = nodes => nodes.map(node => typeof node === 'string' ? node : text(node.children)).join('')
const styles = nodes => byTag(nodes, 'style').map(node => text(node.children)).join('\n')
function effectiveDeclaration(body, name) {
  let chosen
  for (const part of body.split(';')) {
    const colon = part.indexOf(':')
    if (colon < 0 || part.slice(0, colon).trim().toLowerCase() !== name) continue
    let value = part.slice(colon + 1).trim()
    const important = /!important\s*$/i.test(value)
    value = value.replace(/\s*!important\s*$/i, '')
    if (!chosen || !chosen.important || important) chosen = {value, important}
  }
  return chosen?.value
}
function cssReader(nodes) {
  const flat = styles(nodes).replace(/\s+/g, ' ')
  const escape = selector => selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return {
    has: selector => flat.includes(selector),
    rule(selector) {
      const match = new RegExp('(?:^|[}{,])\\s*' + escape(selector) + '\\s*(?:,|\\{)').exec(flat)
      assert.ok(match, '缺少样式规则: ' + selector)
      const open = match[0].endsWith('{') ? match.index + match[0].length - 1 : flat.indexOf('{', match.index + match[0].length)
      const close = flat.indexOf('}', open)
      assert.ok(open >= 0 && close > open, '样式规则不完整: ' + selector)
      return flat.slice(open + 1, close).split(';').map(part => part.trim()).join(';')
    },
    value(selector, name) {
      return effectiveDeclaration(this.rule(selector), name)
    },
  }
}

test('排版、源码和纯文本拖选时隐藏浮层，松开左键后仅对有效选区显示引用和复制', async () => {
  for (const [path,source] of [['稿.md',false],['稿.md',true],['稿.txt',false]]) {
    const {m,window,render}=mount()
    await m.run({action:'create',path,text:'甲乙 丙丁'})
    m.set({source})
    const press=()=>elements(render(),n=>n.props.onPointerDownCapture)[0].props.onPointerDownCapture({button:0,pointerId:1})
    const release=id=>window.dispatchEvent(Object.assign(new Event('pointerup'),{pointerId:id}))
    const actions=()=>byTag(elements(render(),n=>n.props.className==='ka-writing-quote'),'button').map(n=>text(n.children))
    m.select(0,1)
    assert.deepEqual(actions(),['引用','复制'])
    press()
    assert.deepEqual(actions(),[])
    m.select(0,4)
    release(2)
    assert.deepEqual(actions(),[])
    m.select(0,5)
    release(1)
    assert.deepEqual(actions(),['引用','复制'])
    press()
    assert.deepEqual(actions(),[])
    m.select(2,3)
    release(1)
    assert.deepEqual(actions(),[])
  }
})

test('Markdown 与纯文本都渲染引用浮钮，沿用宿主浮层样式并在忙碌或组词时禁用', async () => {
  const {m, render} = mount()
  await m.run({action: 'create', path: '摘录.md', text: '**粗体**和[链接](https://example.org)'})
  m.select(0, 6)
  for (const source of [false, true]) {
    m.set({source})
    for (const lock of [{}, {busy: true}, {composing: true}]) {
      m.set({busy: false, composing: false, ...lock})
      const tree = render()
      const quote = button(tree, '引用')
      assert.ok(quote, '应渲染带可访问名称的引用按钮')
      assert.equal(quote.props.className, 'ka-writing-quote-action')
      assert.equal(quote.props.disabled, Boolean(lock.busy || lock.composing))
      const shell = elements(tree, node => String(node.props.className ?? '').split(/\s+/).includes('ka-writing-quote'))[0]
      assert.ok(shell, '浮钮容器应带宿主风格的引用浮层类名')
      const css = cssReader(tree)
      assert.equal(byTag([shell],'svg').length,2)
      assert.equal(css.value('.ka-writing-quote','border-radius'),'12px')
      assert.match(css.value('.ka-writing-quote','border'), /^1px solid var\(--dsw-alias-border-l1/)
      assert.match(css.value('.ka-writing-quote','background'), /^var\(--dsw-alias-button-floating-fill/)
      assert.match(css.value('.ka-writing-quote','box-shadow'), /^var\(--dsw-elevation-panel/)
      assert.equal(css.value('.ka-writing-quote button','color'),'var(--dsw-alias-label-primary)')
      assert.equal(css.value('.ka-writing-quote button','font'),'var(--dsw-font-xs-13)')
      assert.equal(css.value('.ka-writing-quote button','background'),'transparent')
      assert.equal(css.value('.ka-writing-quote button','min-height'),'32px')
      assert.equal(css.value('.ka-writing-quote button+button::before','content'),'""')
      assert.equal(css.value('.ka-writing-quote button+button::before','width'),'1px')
      assert.match(css.value('.ka-writing-quote button+button::before','background'), /^var\(--dsw-alias-border-l1/)
      // 窗格级按钮默认样式必须排除引用浮钮，否则会覆盖浮钮的字体、圆角、悬浮填充与焦点环。
      for (const selector of [
        '.kw-pane button:not(.dd-swatch):not(.ka-writing-quote-action)',
        '.kw-pane button:not(.dd-swatch):not(.ka-writing-quote-action):enabled:hover',
        '.kw-pane button:not(.ka-writing-quote-action):disabled',
        '.kw-pane :is(button,input):not(.ka-writing-quote-action):focus-visible',
      ]) assert.ok(css.has(selector + '{'), '窗格通用按钮规则不得覆盖引用浮钮: ' + selector)
      assert.equal(css.value('.ka-writing-quote button:focus-visible','background'),'var(--dsw-alias-button-floating-hover)')
      assert.equal(css.value('.ka-writing-quote button:hover:not(:disabled)','background'),'var(--dsw-alias-button-floating-hover)')
    }
  }
  m.set({busy: false, composing: false})

  await m.run({action: 'create', path: '摘录.txt', text: '纯文本正文'})
  m.select(0, 2)
  for (const lock of [{}, {busy: true}, {composing: true}]) {
    m.set({busy: false, composing: false, ...lock})
    const tree = render()
    const quote = button(tree, '引用')
    assert.ok(quote, '纯文本输入框应渲染同一个引用按钮')
    assert.equal(quote.props.className, 'ka-writing-quote-action')
    assert.equal(quote.props.disabled, Boolean(lock.busy || lock.composing))
    assert.equal(byTag(tree, 'textarea').length, 1)
  }
  m.set({busy: false, composing: false})
})

test('工具栏按状态启停并保留名称与提示，窄栏只隐藏文字标签，底部显示状态和字数', async () => {
  const {m, render, workspace} = mount()
  await m.run({action: 'create', path: '草稿.md', text: '甲 乙\n丙'})
  let tree = render()
  const toolbar = elements(tree, node => node.props.role === 'toolbar')[0]
  assert.ok(toolbar)
  assert.equal(toolbar.props['aria-label'], '文稿操作')
  for (const [label, hint] of [
    ['撤销 AI 修改', '撤销 AI 修改'],
    ['重做 AI 修改', '重做 AI 修改'],
    ['保存', '保存 (Ctrl / ⌘ + S)'],
    ['另存副本', '另存并打开副本'],
    ['更多', '新建、打开或另存文稿'],
  ]) {
    const item = button(tree, label)
    assert.ok(item, '缺少工具栏按钮: ' + label)
    assert.equal(item.props.title, hint)
    assert.ok(elements([item], node => node.tag === 'span' && node.props.className === 'ka-writing-label').length === 1)
  }
  const disabled = (nodes, label) => Boolean(button(nodes, label).props.disabled)
  assert.equal(disabled(tree, '撤销 AI 修改'), true)
  assert.equal(disabled(tree, '重做 AI 修改'), true)
  assert.equal(disabled(tree, '保存'), true)
  assert.match(text(byTag(tree, 'footer')), /已保存/)
  assert.equal(disabled(tree, '另存副本'), false)

  await nativeWrite(m, workspace.control, '新 乙\n丙')
  tree = render()
  assert.equal(disabled(tree, '撤销 AI 修改'), false)
  assert.equal(disabled(tree, '保存'), true, '刚保存完成时保存按钮不可用')
  m.set({dirty: true})
  assert.equal(disabled(render(), '保存'), false)
  m.set({dirty: false, busy: true})
  assert.equal(disabled(render(), '另存副本'), true, '载入或文件操作期间禁用另存副本')
  m.set({busy: false})

  tree = render()
  const css = styles(tree)
  assert.match(css, /\.ka-writing-label\{white-space:nowrap\}/)
  assert.match(css, /@container writingbar \(max-width: 480px\)\{\.ka-writing-label\{display:none\}\}/)
  assert.ok(byTag(tree, 'footer').length === 1)
  assert.match(text(byTag(tree, 'footer')), /已同步/)
  assert.match(text(byTag(tree, 'footer')), /3 字/)

  const selected = {key: 'draft-key', text: '暂存正文', updatedAt: 1}
  m.set({stashUnavailable: true, drafts: [selected], recoveryConflict: selected})
  tree = render()
  assert.match(text(byTag(tree, 'footer')), /本地暂存不可用/)
  const recovery = elements(tree, node => node.props['aria-label'] === '草稿恢复')[0]
  assert.ok(recovery, '草稿恢复控件应位于正文上方')
  assert.deepEqual(recovery.children.map(node => node.tag), ['span', 'select', 'button', 'button', 'button'])
  assert.ok(elements([recovery], node => node.tag === 'select' && node.props['aria-label'] === '选择暂存').length === 1)
  for (const label of ['另存暂存', '恢复暂存', '丢弃'])
    assert.equal(elements([recovery], node => node.tag === 'button' && text(node.children) === label).length, 1, label)
  const all = elements(tree, () => true)
  const order = [all.find(n=>n.props.role==='toolbar'), recovery, all.find(n=>n.props.onScrollCapture), byTag(tree,'footer')[0]].map(n=>all.indexOf(n))
  assert.ok(order.every((v,i)=>v>=0 && (!i || v>order[i-1])),JSON.stringify(order))
  m.set({nativeConflict: true, error: true, status: '文件操作期间正文发生变化，已保留本地草稿'})
  const conflict = elements(render(), node => node.props['aria-label'] === '草稿恢复')[0]
  assert.equal(conflict.props.role, 'alert')
  assert.match(text(conflict.children), /已保留本地草稿/)
  assert.ok(button([conflict], '另存当前稿'))
})

test('插件为当前会话注册写作页签与关闭处理器，关闭时保存失败保留草稿并重新展开', async () => {
  const {m, workspace, slots, tabs, closeHandlers, opened, render} = mount()
  assert.equal(tabs.length, 1)
  assert.equal(tabs[0].id, 'dsh-writing')
  assert.equal(tabs[0].kind, 'writing')
  assert.equal(tabs[0].keepMounted, true)
  assert.equal(tabs[0].title(), '写作')
  assert.equal(tabs[0].guide[0].id, 'writing')
  for (const name of [
    'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title', 'conversation.session.header.actions',
    'conversation.hero.options', 'sidebar.right.tab.document.actions',
  ]) assert.ok(slots.has(name), name)
  assert.equal(closeHandlers.length, 1)
  assert.equal(closeHandlers[0].kind, 'writing')

  await m.run({action: 'create', path: '草稿.md', text: '原文'})
  render()
  m.manual('新稿')
  workspace.control.failSaves = () => '磁盘写入失败'
  closeHandlers[0].handler('s1')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(m.snapshot().text, '新稿')
  assert.equal(m.snapshot().dirty, true)
  assert.equal(m.snapshot().status, '磁盘写入失败')
  assert.equal(workspace.control.disk('草稿.md'), '原文')
  assert.deepEqual(opened, [{sid: 's1', kind: 'writing'}], '保存失败应重新展开当前写作页签')
  assert.equal(workspace.sessionStorageFor('s1').get('dsh-writing:v2:hidden:s1'), undefined)

  workspace.control.failSaves = null
  closeHandlers[0].handler('s1')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(workspace.control.disk('草稿.md'), '新稿')
  assert.equal(workspace.sessionStorageFor('s1').get('dsh-writing:v2:hidden:s1'), '1')
  assert.deepEqual(opened, [{sid: 's1', kind: 'writing'}], '保存成功后只隐藏，不再重新展开')
})

test('纯文本在搜索读取期间可输入，提交期间及结果核对时只读，失败后解锁', async () => {
  const {m, workspace, render} = mount()
  const path = '测试.txt'
  await m.run({action: 'create', path, text: '原文'})
  const area = () => byTag(render(), 'textarea')[0].props
  assert.ok((await m.run({action: 'nativeBegin', id: 'read', path, reading: true})).success)
  assert.equal(area().readOnly, false)
  area().onChange({target: {value: '正在输入'}})
  assert.ok((await m.run({action: 'nativeEnd', id: 'read'})).success)
  assert.ok((await m.run({action: 'nativeBegin', id: 'write', path})).success)
  assert.equal(area().readOnly, true)
  const gate = Promise.withResolvers()
  workspace.control.readGate = gate.promise
  const ending = m.run({action: 'nativeEnd', id: 'write', failed: true, committed: false})
  assert.equal(area().readOnly, true)
  gate.resolve()
  assert.equal((await ending).success, true)
  assert.equal(area().readOnly, false)
  assert.equal(area().value, '正在输入')
  assert.equal(workspace.control.disk(path), '正在输入')
})


test('正文快捷键只处理手改，工具栏与对话共用 AI 历史', async () => {
  assert.deepEqual(manualKeys.map(k => [k.key, k.preventDefault]), [['Mod-z', true], ['Mod-Shift-z', true]])
  const {m, workspace, render} = mount()
  const area = () => byTag(render(), 'textarea')[0].props
  function press(shiftKey, metaKey = false) {
    let prevented = false
    area().onKeyDown({key: shiftKey ? 'Z' : 'z', shiftKey, ctrlKey: !metaKey, metaKey,
      currentTarget: {scrollTop: 0}, nativeEvent: {}, preventDefault() { prevented = true }})
    assert.ok(prevented)
    return area().value
  }
  await m.run({action: 'create', path: '草稿.txt', text: '开头\n中间\n结尾'})
  await nativeWrite(m, workspace.control, '起初\n中间\n后来')
  assert.equal(press(false), '起初\n中间\n后来')
  assert.ok(m.snapshot().canUndo)
  area().onChange({target: {value: '起初\n中间手改\n后来', selectionEnd: 7}})
  await button(render(), '撤销 AI 修改').props.onClick()
  assert.equal(area().value, '开头\n中间手改\n结尾')
  assert.equal(press(true), '开头\n中间手改\n结尾')
  assert.ok(m.snapshot().canRedo)
  assert.ok((await m.run({action: 'redo'})).success)
  assert.equal(press(false, true), '起初\n中间\n后来')
  assert.equal(press(true, true), '起初\n中间手改\n后来')
  assert.equal(press(false), '起初\n中间\n后来')
  assert.equal(press(true), '起初\n中间手改\n后来')
  await m.run({action: 'create', path: '新稿.txt', text: '独立新稿'})
  assert.equal(press(false), '独立新稿')
})

test('底栏说明 AI 历史冲突，保存失败时优先展示错误', async () => {
  const {m, render} = mount()
  await m.run({action: 'create', path: '稿.md', text: '原稿'})
  m.set({historyNotice: '手改与 AI 修改重叠'})
  const footer = () => text(byTag(render(), 'footer'))
  assert.match(footer(), /手改与 AI 修改重叠/)
  m.set({error: true, status: '磁盘写入失败'})
  assert.match(footer(), /磁盘写入失败/)
  assert.doesNotMatch(footer(), /手改与 AI 修改重叠/)
})
test('W-A 文档预览可编辑两种格式且不覆盖未保存原稿',async()=>{
  for(const path of ['目录/a.md','目录/b.txt']){
    const {slots,m,workspace,opened}=mount()
    workspace.control.put(path,'预览正文')
    const preview=slots.get('sidebar.right.tab.document.actions')
    assert.equal(preview({sessionId:'s1',absolutePath:'a.pdf'}),null)
    const [entry]=expand(preview({sessionId:'s1',absolutePath:path}))
    assert.equal(text(entry.children),'编辑')
    let confirms=0
    m.bind({visible:()=>true,reveal:()=>++confirms>0})
    await entry.props.onClick()
    assert.equal(confirms,1)
    assert.equal(m.snapshot().path,path)
    assert.equal(m.snapshot().text,'预览正文')
    assert.equal(opened.at(-1).kind,'writing')
    const title=slots.get('sidebar.right.pane.tab.title')({sessionId:'s1'})
    assert.equal(title.props.title,path)
  }
})

test('切会话卸载时释放当前订阅，展示只作用于对应会话',()=>{
  const {m,start,opened}=mount('A')
  let stopped=false
  m.watch=show=>{show();return ()=>{stopped=true}}
  const stop=start()
  assert.deepEqual(opened,[{sid:'A',kind:'writing'}])
  stop()
  assert.equal(stopped,true)
})

test('另存保留子目录、多点文件名，取消后焦点回到快捷按钮',async()=>{
  for(const ext of ['md','txt']){
    const {m,render}=mount()
    await m.run({action:'create',path:'目录/a.b.'+ext,text:'正文'})
    const copy=button(render(),'另存副本')
    let focused=false
    copy.props.onClick({currentTarget:{focus(){focused=true}}})
    const dialog=elements(render(),n=>n.props.role==='dialog')[0]
    assert.equal(byTag([dialog],'input')[0].props.value,'目录/a.b-副本.'+ext)
    byTag([dialog],'button')[0].props.onClick()
    await new Promise(resolve=>setTimeout(resolve,10))
    assert.ok(focused)
  }
})

test('关闭保存失败前已打开另一种标签，不重新抢回写作视图',async()=>{
  const {m,render,workspace,closeHandlers,opened,hostTabs}=mount()
  await m.run({action:'create',path:'a.md',text:'磁盘'})
  render()
  m.manual('最新')
  const gate=Promise.withResolvers()
  workspace.control.saveGate=gate.promise
  closeHandlers[0].handler('s1')
  assert.ok(m.snapshot().saving)
  hostTabs.push({kind:'document',id:'new'})
  workspace.control.failSaves=()=> '保存失败'
  gate.resolve()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(opened.length,0)
  assert.equal(workspace.control.drafts()[0].text,'最新')
  assert.equal(workspace.control.disk('a.md'),'磁盘')
})

test('恢复后底栏与磁盘、内存分别核对',async()=>{
  const {m,workspace,render}=mount()
  const first=workspace.createEditor('s1')
  await first.run({action:'create',path:'稿.md',text:'磁盘'})
  first.manual('草稿')
  first.flushStash()
  assert.ok(await m.open('read','稿.md'))
  assert.match(text(byTag(render(),'footer')),/已恢复草稿，尚未保存/)
  assert.ok(m.snapshot().dirty)
  assert.equal(m.snapshot().text,'草稿')
  assert.equal(workspace.control.disk('稿.md'),'磁盘')
})

test('Markdown 快捷键执行真实 CodeMirror 命令，外部变化不进手改历史',async()=>{
  const {EditorState,Transaction}=await import('./markdown/node_modules/@codemirror/state/dist/index.js')
  const {history}=await import('./markdown/node_modules/@codemirror/commands/dist/index.js')
  let state=EditorState.create({doc:'初稿',extensions:[history()]})
  const press=i=>manualKeys[i].run({state,dispatch(tr){state=tr.state}})
  state=state.update({changes:{from:2,insert:'手改'}}).state
  state=state.update({changes:{from:0,insert:'AI'},annotations:Transaction.addToHistory.of(false)}).state
  assert.ok(press(0))
  assert.equal(state.doc.toString(),'AI初稿')
  assert.equal(press(0),false)
  assert.ok(press(1))
  assert.equal(state.doc.toString(),'AI初稿手改')
})

test('Markdown 两种模式明确当前选中状态，纯文本无模式操作',async()=>{
  const {m,render}=mount()
  await m.run({action:'create',path:'a.md',text:'**正文**'})
  for(const label of ['源码','排版']){
    const tree=render()
    assert.equal(button(tree,label)?.props['aria-pressed'],false)
    assert.equal(button(tree,label==='源码'?'排版':'源码')?.props['aria-pressed'],true)
    button(tree,label).props.onClick()
    assert.equal(m.snapshot().source,label==='源码')
    assert.equal(m.snapshot().text,'**正文**')
  }
  await m.run({action:'create',path:'a.txt',text:'正文'})
  for(const label of ['排版','源码'])assert.equal(button(render(),label),undefined)
})

test('后台快照保留本窗口的模式与手改选区，切稿清除选区',async()=>{
  const {m}=mount()
  await m.run({action:'create',path:'a.md',text:'原文'})
  m.set({source:true})
  m.select(0,2)
  const {selected,source,...state}=m.snapshot()
  m.receive({...state,text:'原文续写'})
  assert.equal(m.snapshot().source,true)
  assert.deepEqual(m.snapshot().selected,{start:0,end:2})
  m.receive({...state,path:'b.md'},true)
  assert.equal(m.snapshot().selected,false)
})

test('窄栏浮层跟随系统主题，工具栏和底栏留在滚动正文之外',async()=>{
  const {m,render}=mount()
  await m.run({action:'create',path:'a.md',text:'正文'})
  button(render(),'另存副本').props.onClick({currentTarget:null})
  const tree=render()
  const dialog=elements(tree,node=>node.props.role==='dialog')[0]
  assert.match(dialog.props.style.background,/^var\(--dsw-alias-bg-layer-1/)
  assert.match(dialog.props.style.border,/var\(--dsw-alias-border-l1/)
  const css=cssReader(tree)
  assert.equal(css.value('.kw-pane footer','flex-shrink'),'0')
  assert.equal(css.value('.kw-recovery','max-height'),'35%')
  assert.equal(css.value('.kw-recovery','overflow'),'auto')
})

test('宿主工具栏、菜单与副本弹窗保留定位和焦点', async () => {
  const calls = {}
  const stub = (name, render) => props => {
    calls[name] = props
    return render(props)
  }
  const {m, render} = mount('host', {
    Button: stub('Button', props => ({type:'button', props})),
    Input: stub('Input', props => ({type:'input', props})),
    Tooltip: stub('Tooltip', props => props.children),
    Menu: stub('Menu', props => props.anchor),
    Modal: stub('Modal', props => [props.children, props.footer]),
    SegmentedControl() { throw Error('tab 无法匹配 W02 的 button 定位') },
  })
  render()
  assert.equal(calls.Input?.['aria-label'], '文稿路径')
  await m.run({action:'create',path:'稿.md',text:'正文'})
  const tree = render()
  assert.equal(button(tree,'源码').props['aria-pressed'], false)
  assert.equal(calls.Button['aria-label'], '更多')
  assert.equal(calls.Tooltip.label, '新建、打开或另存文稿')
  let focused = false
  const more = button(tree,'更多')
  more.props.ref.current = {focus(){focused = true}}
  more.props.onClick()
  render()
  assert.equal(calls.Menu.open,true)
  let menuName
  calls.Menu.items[0].label.props.ref({closest(selector){
    assert.equal(selector,'[role="menu"]')
    return {setAttribute(key,value){if(key==='aria-label')menuName=value}}
  }})
  assert.equal(menuName,'文稿更多操作')
  assert.deepEqual(calls.Menu.items.map(i=>text(expand(i.label))), ['新建文稿','打开文稿','另存副本'])
  calls.Menu.onSelect(calls.Menu.items[2].id)
  const dialog = render()
  assert.equal(calls.Menu.open,false)
  assert.equal(calls.Modal.open,true)
  assert.equal(calls.Modal.title,'另存副本')
  assert.equal(calls.Input['aria-label'],'副本文件名')
  assert.equal(calls.Input.value,'稿-副本.md')
  assert.ok('data-modal-autofocus' in calls.Input)
  assert.ok(byTag(dialog,'button').some(b=>text(b.children)==='确认'))
  calls.Modal.onClose()
  await new Promise(resolve=>setTimeout(resolve,0))
  assert.ok(focused)
})

test('简体中文和英文词典的键、具名参数及客户端注入契约一致',async()=>{
  const {dictionary}=await import('./ui.mjs')
  const params=value=>value.match(/\{\w+\}/g)?.sort()??[]
  const languages=['zh','en','ja','es','fr','de','ru','pt']
  assert.deepEqual(Object.keys(dictionary),languages)
  for(const words of Object.values(dictionary)){
    assert.deepEqual(Object.keys(words).sort(),Object.keys(dictionary.zh).sort())
    for(const [key,value] of Object.entries(words)){
      assert.ok(value.trim(),key)
      assert.deepEqual(params(value),params(dictionary.zh[key]),key)
    }
  }
  const {default:pkg}=await import('./package.json',{with:{type:'json'}})
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'))
  assert.ok(createClient(()=>({})).inject.includes('locale'))
})
