// capabilities.py prepends this probe to the installed index.mjs.
import {localRoot} from './files.mjs'

// Only called in a disposable test profile, on its own synthetic fixtures.
export async function probeMove(ctx,sid){
  const fs=ctx.fs, cwd=localRoot(await ctx.workspaceFiles.scopeOf(sid),sid)
  if(!cwd)throw Error('工作区不可用')
  const resolve=name=>fs.resolve(name,{cwd})
  const policy=ctx.get?.('sandboxPolicy')?.resolve({session:ctx.sessions.get(sid)})
  async function move(from,to,{stale=false,hunks}={}){
    const source=await resolve(from), destination=await resolve(to)
    const {version}=await fs.stat(source)
    try{
      const result=await fs.moveFile(source,destination,{
        expectedSource:{version:stale?'stale':version},expectedDestination:{kind:'createIfAbsent'},hunks
      },undefined,policy)
      return {deleted:result.sourceDeleted,code:result.sourceFailure?.code}
    }catch(e){return {code:e.code||e.message}}
  }
  return {
    collision:await move('move.txt','taken.txt'),
    stale:await move('move.txt','moved.txt',{stale:true}),
    valid:await move('move.txt','moved.txt'),
    locked:await move('locked.txt','second.txt'),
    guarded:await move('guarded.txt','safe.txt',{hunks:[
      {lineNumber:1,oldLines:['One'],newLines:['\uFEFFOne'],isEndOfFile:false}
    ]})
  }
}
