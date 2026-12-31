// Resolve local files from the unpacked tgz. Only the host interfaces are substituted.
import assert from 'node:assert/strict'
import '../helpers/host-modules.mjs'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const load = key => import(pathToFileURL(resolve(pkg.exports[key])))
const { default: Service } = await load('.')
const instance = new Service({})
assert.equal(instance.id, 'writingTogether')
assert.deepEqual(Service.inject, ['typert', 'storageDomain', 'workspaceFiles', 'fs', 'workingDirectory', 'tools', 'sessions', 'agents', 'systemPrompt'])
assert.equal(typeof instance[Symbol.for('service-init')], 'function')
assert.equal(Service.Config({}).polishTier.get(), 'light')
assert.throws(()=>Service.Config({polishTier:'invalid'}))
assert.deepEqual(globalThis.registrations.sort(), [['request', 'request'], ['watch', 'stream']])
const { TYPERT } = await load('./typert')
assert.equal(TYPERT.package, pkg.name)
assert.equal(TYPERT.face, 'host')
assert.deepEqual(TYPERT.invocations.map(x => [x.service, x.mode, x.cancellation?.parameter]),
  [[instance.id, undefined, undefined], [instance.id, 'stream', 'signal']])
