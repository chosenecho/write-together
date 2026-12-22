// L0 static check for one plugin repository: node tests/check-plugin.mjs [--json]
import {existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'

const args = process.argv.slice(2)
const json = args.includes('--json')
const dir = join(import.meta.dirname, '..')
const failures = []
const fail = message => failures.push(message)
const exists = path => existsSync(join(dir, path))

let pkg = {}
try { pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) }
catch (error) { fail('package.json unreadable: ' + error.message) }

if (!/^dsh-[a-z0-9-]+$/.test(pkg.name ?? '')) fail('name must look like dsh-<name>')
if (!/^\d+\.\d+\.\d+$/.test(pkg.version ?? '')) fail('version must be a release x.y.z')
if (pkg.type !== 'module') fail('type must be module')
if (!pkg.engines?.node) fail('engines.node missing')
if (!pkg.engines?.dsh) fail('engines.dsh missing')
if (!pkg.scripts?.test) fail('scripts.test missing; npm test is the unit test entry')

const slug = /^github:([\w.-]+\/[\w.-]+)$/.exec(pkg.repository ?? '')?.[1]
if (!slug) fail('repository must be github:<owner>/<repo>')
else if (pkg.homepage !== 'https://github.com/' + slug) fail('homepage must match repository')

for (const path of ['README.md', 'LICENSE']) if (!exists(path)) fail('missing ' + path)
if (!pkg.icon || !exists(pkg.icon)) fail('icon missing: ' + pkg.icon)
if (!pkg.dsh?.bundle?.patch || !exists(pkg.dsh.bundle.patch)) fail('dsh.bundle.patch missing: ' + pkg.dsh?.bundle?.patch)
if (pkg.dsh?.client && !pkg.exports?.['./client']) fail('dsh.client needs a ./client export')

const exportTargets = Object.values(pkg.exports ?? {}).flatMap(v => typeof v === 'string' ? [v] : Object.values(v))
if (!pkg.exports?.['.']) fail('exports["."] missing')
for (const target of exportTargets) if (!exists(target)) fail('export target missing: ' + target)
for (const file of pkg.files ?? []) if (!exists(file)) fail('files entry missing: ' + file)

const result = {plugin: pkg.name ?? null, version: pkg.version ?? null, dir, pass: failures.length === 0, failures}
if (json) console.log(JSON.stringify(result))
else {
  console.log(`${result.pass ? 'PASS' : 'FAIL'} L0 ${pkg.name ?? dir}@${pkg.version ?? '?'}`)
  for (const message of failures) console.log('  - ' + message)
}
process.exitCode = result.pass ? 0 : 1
