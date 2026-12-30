// Node's structured events keep translated test names and skip reasons intact.
import { relative } from 'node:path'
import { inspect } from 'node:util'

export default async function* report(events) {
  for await (const { type, data } of events) {
    if (!['test:pass', 'test:fail'].includes(type)) continue
    if (type === 'test:fail') console.error(data.name, inspect(data.details?.error, {depth: 4}))
    if (data.details?.type === 'suite') continue
    const status = data.todo ? 'TODO' : data.skip ? 'SKIP' : type === 'test:pass' ? 'PASS' : 'FAIL'
    yield JSON.stringify({
      file: relative(process.cwd(), data.file).replaceAll('\\', '/'),
      name: data.name, status, reason: String(data.skip || data.todo || ''),
      ...(status === 'FAIL' && {assertion: data.details?.error?.cause?.code === 'ERR_ASSERTION'})
    }) + '\n'
  }
}
