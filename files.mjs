const limit = 1024 * 1024
const manuscript = /\.(md|txt)$/i

async function listDrafts(fs, root) {
  const paths = [], signal = AbortSignal.timeout(9000)
  const folders = [{target:root, prefix:''}]
  for (const {target,prefix} of folders) {
    for (const entry of await fs.listDir(target,signal)) {
      const {name,type,target:child,size} = entry
      if (name.startsWith('.') || /[\x00-\x1f:\/\\]/.test(name) || !fs.contains(root,child)) continue
      if (type === 'directory' && name !== 'node_modules') {
        folders.push({target:child,prefix:prefix+name+'/'})
      } else if (type === 'file' && manuscript.test(name) && !(size > limit)) {
        paths.push(prefix+name)
      }
    }
  }
  return {paths}
}

export async function document(ctx, {sessionId, action, path, text, version, signal}) {
  const scope = await ctx.workspaceFiles.scopeOf(sessionId)
  if (!scope) throw Error('scope')
  if (action === 'list') return listDrafts(ctx.fs,await ctx.fs.resolve(scope.workspaceRoot))
  if (typeof path !== 'string' || !manuscript.test(path) ||
      /[\x00-\x1f:]/.test(path.replace(/^[a-z]:[\\/]/i, '/')) ||
      path.split(/[\\/]/).includes('..')) throw Error('path')
  const fs = ctx.fs
  const root = await fs.resolve(scope.workspaceRoot)
  const file = await fs.resolve(path, {cwd:scope.workspaceRoot})
  if (!fs.contains(root, file) || !/\.(md|txt)$/i.test(fs.processPath(file))) throw Error('path')
  if (action === 'read') {
    const info = await fs.stat(file)
    if (info.type !== 'file' || info.size > limit) throw Error('size')
    if (version && version === info.version) return {unchanged:true,version}
    const bytes = await fs.readBytes(file, undefined, limit)
    const content = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
    if (content.includes('\0') || (await fs.stat(file)).version !== info.version) throw Error('read')
    return {text:content,version:info.version,workspaceId:scope.workspaceRoot,filePath:fs.processPath(file)}
  }
  if (typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text)>limit) throw Error('size')
  if (action !== 'create' && !(action === 'save' && typeof version === 'string' && version)) throw Error('action')
  if (action === 'create') {
    // Some providers surface a generic write failure on collision.
    // The atomic createIfAbsent guard below still handles races.
    const existing = await fs.stat(file).catch(e=>{
      if (e.code !== 'FS_NOT_FOUND') throw e
    })
    if (existing) throw Object.assign(Error('exists'),{code:'FS_ALREADY_EXISTS'})
  }
  const intent = action === 'create' ? {kind:'createIfAbsent'} : {kind:'replaceIfVersion',version}
  const policyService=ctx.get?.('sandboxPolicy')
  const session=policyService ? ctx.sessions.get(sessionId) : undefined
  if(policyService && !session) throw Error('session')
  const policy=policyService?.resolve({session})
  signal?.throwIfAborted()
  const saved = await fs.writeText(file,text,intent,signal,policy)
  return {version:saved.version,workspaceId:scope.workspaceRoot,filePath:fs.processPath(file)}
}
