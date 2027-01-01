// Verify the artifact a loader receives, not the source used to build it.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
assert.equal(pkg.engines.dsh, '0.4.0-rc.2')
for (const [name, version] of Object.entries(pkg.peerDependencies)) {
  if (name.startsWith('@deepseek-ai/dsh-')) assert.equal(version, pkg.engines.dsh, name)
}
assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '4.3.0')
assert.equal(pkg.devDependencies['@deepseek-ai/dsh-tools'], pkg.engines.dsh)
const markdown = JSON.parse(readFileSync('markdown/package.json', 'utf8'))
assert.equal(markdown.dependencies['@deepseek-ai/dsh-typert-protocol'], pkg.engines.dsh)
assert.equal(pkg.name, 'dsh-writing-together')
assert.equal(pkg.exports['.'], './index.mjs')
assert.equal(pkg.exports['./client'], './bundle.js')
assert.deepEqual(pkg.dsh.client, {
  "platform": "web",
  "immediately": true,
  "inject": [
    "@deepseek-ai/dsh-client-locale",
    "@deepseek-ai/dsh-client-ui-sidebar-right",
    "@deepseek-ai/dsh-client-ui-conversation",
    "@deepseek-ai/dsh-api-remote-access"
  ]
})
const seen = []
globalThis.window = { __ModuleLoader__: { load: module => seen.push(module) } }

await import(pathToFileURL(resolve(pkg.exports['./client'])))
assert.deepEqual(seen.map(m => [m.id, typeof m.factory]), [[pkg.name, 'function']])
