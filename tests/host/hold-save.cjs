// Isolated stress test only. Pause after the real domain commit, before returning to the writer.
const fs = require('node:fs')
const path = require('node:path')
const marker = path.join(process.env.DSH_HOME,'hold-save')
const domain = path.join(process.env.DSH_HOME,'storages','dsh_writing.json')
for (const method of ['rename','writeFile']) {
  const original = fs.promises[method]
  fs.promises[method] = async function(...args) {
    const result = await original.apply(this,args)
    if (String(args[method==='rename'?1:0])===domain && fs.existsSync(marker)) {
      const rows = JSON.parse(fs.readFileSync(domain,'utf8')).tables.sessions
      if(Object.values(rows).some(r=>r.pending==='large.txt')) {
        fs.writeFileSync(marker+'.paused','paused')
        await new Promise(resolve=>setTimeout(resolve,30000))
      }
    }
    return result
  }
}
require('node:module').syncBuiltinESMExports()
