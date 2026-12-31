// 发布产物一致性（L0/L1 的离线补充）：核对 npm pack 清单、插件补丁与已提交的 bundle.js。
// 真实部署由本仓宿主场景 通过 npm pack 产物在隔离宿主中复验。
import test from 'node:test'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {dirname, join} from 'node:path'

const root = dirname(fileURLToPath(import.meta.url))
const read = path => readFileSync(join(root, path), 'utf8').replace(/\r\n/g, '\n')
const pkg = JSON.parse(read('package.json'))

test('package.json 声明可发布入口，文件白名单固定只含运行所需文件且均存在', () => {
  assert.equal(pkg.name, 'dsh-writing-together')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE')
  assert.match(read('LICENSE'), /^SPDX-License-Identifier: LicenseRef-MITNC-1\.1$/m)
  assert.ok(pkg.engines?.node && pkg.engines?.dsh)
  assert.equal(pkg.exports['.'], './index.mjs')
  assert.equal(pkg.exports['./client'], './bundle.js')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh?.client?.platform, 'web')

  const expectedFiles = [...['en','zh','ja','es','fr','de','ru','pt'].map(lang=>`locale/${lang}.json`),'wire.mjs','submission.mjs','service.mjs','replica.mjs','tools.mjs',
    'icons/icon.png', 'index.mjs', 'native.mjs', 'files.mjs', 'client.js', 'settings.mjs', 'ui.mjs', 'editor.mjs', 'bundle.js',
    'cordis.patch.yml', 'markdown/build.mjs', 'markdown/editor.mjs', 'markdown/layout.mjs',
    'markdown/package.json', 'markdown/package-lock.json', 'README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.md',
  ].sort()
  assert.deepEqual([...pkg.files].sort(), expectedFiles,
    'package.json#files 必须保持固定允许集，辅助脚本和测试夹具不得进入发布包')
  for (const file of pkg.files) {
    assert.ok(existsSync(join(root, file)), '白名单文件不存在: ' + file)
    assert.ok(!/^(?:tests|docs|\.github)[/\\]/.test(file), '测试或文档目录不应发布: ' + file)
    assert.ok(!/\.test\.mjs$/.test(file) && file !== 'RELEASING.md' && !file.includes('node_modules'), '开发文件不应发布: ' + file)
  }
})

test('服务端和客户端入口引用的本地模块都在发布白名单内，补丁指向本插件', () => {
  const shipped = new Set(pkg.files)
  const seen = new Set()
  const visit = file => {
    if (seen.has(file)) return
    seen.add(file)
    assert.ok(shipped.has(file), '运行时模块未列入发布文件: ' + file)
    const source = read(file)
    for (const [, specifier] of source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue
      const target = join(dirname(file), specifier).replaceAll('\\', '/')
      visit(target)
    }
  }
  visit('index.mjs')
  visit('client.js')
  assert.ok(seen.has('index.mjs') && seen.has('native.mjs') && seen.has('files.mjs') && seen.has('settings.mjs'))

  const patch = read('cordis.patch.yml')
  assert.match(patch, /id:\s*ka-writing/)
  assert.match(patch, new RegExp('name:\\s*' + pkg.name + '\\b'))
  assert.equal(pkg.peerDependencies['@deepseek-ai/schemastery'], '3.21.1-alpha.1')
})

test('bundle.js 内嵌构建后的 client.js 与编辑器代码，保留第三方许可声明', () => {
  const bundle = read('bundle.js')
  assert.ok(bundle.startsWith('/*!\n'), 'bundle 应保留许可声明头')
  let entry
  const window = {__ModuleLoader__: {load(value) { entry = value }}}
  vm.runInNewContext(bundle, {window}, {filename: 'bundle.js'})
  assert.equal(entry.id, pkg.name)
  const plugin = entry.factory(name => {
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client') return {Button: 'button'}
    assert.equal(name, 'react')
    return {}
  })
  assert.equal(typeof plugin.apply, 'function')
  assert.ok(plugin.inject.includes('locale'))
  assert.ok(plugin.inject.includes('remote:settings'), '设置页按宿主规范注入设置服务')
  assert.ok(!bundle.includes('settings.section'))
  assert.ok(bundle.includes('plugins.bundle.config') && bundle.includes('settings/document-updated') && bundle.includes('ka-writing'))
  assert.ok(!bundle.includes('require("@codemirror")'), '编辑器已打包，不应在运行时按模块名加载 CodeMirror')
  for (const name of ['@codemirror/view', '@codemirror/state', '@codemirror/commands', '@lezer/markdown', '@marijn/find-cluster-break'])
    assert.ok(bundle.includes(name), '缺少许可声明: ' + name)
  assert.match(bundle.slice(0, bundle.indexOf('\n*/')), /MIT License/)
  const notices = read('THIRD-PARTY-NOTICES.md')
  assert.match(notices, /CodeMirror|Lezer|MIT/i)
})

test('Typert 描述同时匹配客户端、服务名称、参数与可取消的订阅',async()=>{
  const {registerHooks}=await import('node:module')
  const hook=registerHooks({resolve(specifier,context,next){
    if(specifier==='zod'||specifier==='@deepseek-ai/dsh-typert-protocol/remote-info')
      return next(specifier,{...context,parentURL:new URL('./markdown/build.mjs',import.meta.url).href})
    return next(specifier,context)
  }})
  try{
    const {TYPERT}=await import(pkg.exports['./typert'])
    assert.equal(TYPERT.package,pkg.name)
    assert.equal(TYPERT.face,'host')
    const [request,watch]=TYPERT.invocations
    assert.equal(TYPERT.invocations.length,2)
    assert.equal(watch.mode,'stream')
    assert.equal(watch.cancellation.parameter,'signal')
    assert.equal(request.mode,undefined)
    for(const endpoint of [request,watch]){
      assert.equal(endpoint.service,'writingTogether')
      assert.deepEqual(endpoint.parameters.map(p=>p.name),['body'])
      assert.equal(endpoint.result.typeSymbol,'string')
      assert.ok(read('bundle.js').includes(endpoint.service+'/'+endpoint.method))
      assert.ok(read('index.mjs').includes(endpoint.method+'(body'))
    }
    for(const entry of ['index.mjs','client.js','bundle.js','editor.mjs','replica.mjs'])
      assert.ok(!read(entry).includes('/ka-writing'))
  }finally{hook.deregister()}
})
