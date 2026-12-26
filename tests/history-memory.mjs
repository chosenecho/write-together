import {Manuscripts} from '../service.mjs'
import {fixture} from './helpers/workspace.mjs'
import {strict as assert} from 'node:assert'
import {randomBytes} from 'node:crypto'
import {statSync} from 'node:fs'

if(!global.gc)throw Error('use node --expose-gc tests/history-memory.mjs')
const size=1048000
const sample=()=>{
  global.gc();global.gc()
  const {heapUsed,external,rss}=process.memoryUsage()
  return {heapUsed,external,live:heapUsed+external,rss}
}
const mode=process.argv[2]??'local'
const body=(sid,i)=>mode==='random'?randomBytes(size/4*3).toString('base64'):
  mode==='rewrite'?(i.toString().padStart(2,'0')+'abcde.\n').repeat(Math.floor(size/9)):
  'a'.repeat(size-4)+String(i).padStart(4,'0')
const {ctx,control}=fixture()
ctx.workspaceFiles.scopeOf=id=>({sessionId:id,roots:[{host:{kind:'local'},rootDir:'/work'}]})
const table=new Map()
table.put=table.set
const svc=new Manuscripts(ctx,table)
const baseline=sample()
for(let n=0;n<3;n++){
  const sid='s'+n,path=sid+'.txt'
  control.put('/work/'+path,body(sid,0))
  await svc.execute(sid,{action:'open',path})
  for(let i=1;i<=20;i++){
    const id=String(i)
    assert.ok((await svc.execute(sid,{action:'nativeBegin',path,id})).success)
    control.put('/work/'+path,body(sid,i))
    assert.ok((await svc.execute(sid,{action:'nativeEnd',path,id})).success)
  }
}
const hot=sample()
const start=performance.now()
async function flush(){
  for(const promise of [...svc.books.values()]){
    const b=await promise
    clearTimeout(b.idle)
    await svc.hibernate(b)
  }
}
await flush()
const ms=performance.now()-start
for(let i=0;i<3;i++){global.gc();await new Promise(r=>setImmediate(r))}
const idle=sample()
assert.equal(svc.books.size,0)
const compressed=[...svc.cold.values()].reduce((n,row)=>n+statSync(row.file).size,0)
const startLoad=performance.now()
const b=await svc.load('s0')
const reloadMs=performance.now()-startLoad
const final=b.m.snapshot().text
for(const action of ['undo','redo'])for(let i=0;i<20;i++){
  const r=await svc.execute('s0',{action})
  assert.equal(r.success,true,r.error)
  control.stats.writes.length=0
}
assert.equal(b.m.snapshot().text,final)
console.log(JSON.stringify({mode,bytes:Buffer.byteLength(final),sessions:3,steps:20,baseline,hot,idle,compressed,ms,reloadMs,idleBooks:0,reloadedBooks:svc.books.size,undoRedo:40}))
await svc.dispose()
