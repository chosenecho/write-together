import {isAbsolute} from 'node:path'

// Keep the original root string as the identity used by persisted rows and browser drafts.
export async function workspaceRoot(ctx,sessionId,expected,signal){
  const scope=await ctx.workspaceFiles.scopeOf(sessionId,signal)
  const binding=Array.isArray(scope?.roots)&&scope.roots.length===1?scope.roots[0]:undefined
  const root=binding?.rootDir
  if(scope?.sessionId!==sessionId || binding?.host?.kind!=='local' ||
     typeof root!=='string'||!isAbsolute(root)||root.includes('\0')||
     (expected!==undefined && root!==expected))
    throw Error('无法核对文稿工作区 (scope)，需要唯一的本机绝对目录')
  return root
}

const limit = 1024 * 1024
const manuscript = /\.(md|txt)$/i

async function listDrafts(fs, root, detailed) {
  const paths = [], signal = AbortSignal.timeout(9000)
  const seen=new Set(),directories=['']
  let partial=false
  const folders = [{target:root, prefix:''}]
  for (const {target,prefix} of folders) {
    const key=target.targetKey??fs.processPath(target)
    if(seen.has(key))continue
    seen.add(key)
    let entries
    try{entries=await fs.listDir(target,signal)}
    catch(e){if(!prefix||!detailed)throw e;partial=true;continue}
    if(prefix)directories.push(prefix.slice(0,-1))
    for (const entry of entries) {
      const {name,type,target:child,size} = entry
      if (name.startsWith('.') || /[\x00-\x1f:\/\\]/.test(name) || !fs.contains(root,child)) continue
      if (type === 'directory' && name !== 'node_modules') {
        folders.push({target:child,prefix:prefix+name+'/'})
      } else if (type === 'file' && manuscript.test(name) && !(size > limit)) {
        paths.push(prefix+name)
      }
    }
  }
  return detailed?{paths,directories,partial}:{paths}
}

export async function document(ctx, {sessionId, action, path, text, version, signal, expectedRoot, expectedKey}) {
  const workspaceId=await workspaceRoot(ctx,sessionId,expectedRoot,signal)
  if (action === 'list'||action==='catalog') return listDrafts(ctx.fs,await ctx.fs.resolve(workspaceId),action==='catalog')
  if (typeof path !== 'string' || !manuscript.test(path) ||
      /[\x00-\x1f:]/.test(path.replace(/^[a-z]:[\\/]/i, '/')) ||
      path.split(/[\\/]/).includes('..')) throw Error('path')
  const fs = ctx.fs
  const root = await fs.resolve(workspaceId)
  const file = await fs.resolve(path, {cwd:workspaceId})
  if(expectedKey!==undefined && (file.targetKey??fs.processPath(file))!==expectedKey)throw Error('文稿位置已变化')
  if (!fs.contains(root, file) || !/\.(md|txt)$/i.test(fs.processPath(file))) throw Error('path')
  if (action === 'read') {
    const info = await fs.stat(file)
    if (!info) throw Object.assign(Error('missing'),{code:'FS_NOT_FOUND'})
    if (info.type !== 'file') throw Error('size')
    if (info.size > limit) throw Object.assign(Error('size'),{code:'WRITING_TOO_LARGE'})
    if (version && version === info.version) return {unchanged:true,version}
    const bytes = await fs.readBytes(file, undefined, limit)
    let content
    try { content = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes) }
    catch { throw Object.assign(new TypeError('Invalid UTF-8 encoding'),{code:'WRITING_ENCODING'}) }
    if (content.includes('\0') || (await fs.stat(file)).version !== info.version) throw Error('read')
    return {text:content,version:info.version,workspaceId,filePath:fs.processPath(file)}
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
  await workspaceRoot(ctx,sessionId,workspaceId,signal)
  const policyService=ctx.get?.('sandboxPolicy')
  const session=policyService ? ctx.sessions.get(sessionId) : undefined
  if(policyService && !session) throw Error('session')
  const policy=policyService?.resolve({session})
  signal?.throwIfAborted()
  const saved = await fs.writeText(file,text,intent,signal,policy)
  return {version:saved.version,workspaceId,filePath:fs.processPath(file)}
}

// DSH moveFile normalizes text. Publish the exact UTF-8 bytes and verify the new
// version before asking the provider to remove only the observed old version.
export async function renameFile(ctx,sessionId,path,destination,version,expectedRoot,expectedKey,destinationKey){
  const original=await document(ctx,{sessionId,action:'read',path,expectedRoot,expectedKey})
  const target={sessionId,path:destination,expectedRoot:original.workspaceId,expectedKey:destinationKey}
  const readCopy=()=>document(ctx,{...target,action:'read'})
  if(original.version!==version)throw Error('原稿版本已变化，请重新核对')
  const saved=await document(ctx,{...target,action:'create',text:original.text})
  const copy=await readCopy()
  if(copy.version!==saved.version || copy.text!==original.text)throw Error('新文件待核对，原稿未删除')
  const {fs}=ctx
  if(copy.filePath!==saved.filePath)throw Error('副本位置已变化')
  const file=await fs.resolve(path,{cwd:original.workspaceId})
  await workspaceRoot(ctx,sessionId,original.workspaceId)
  const policy=ctx.get?.('sandboxPolicy'),session=policy&&ctx.sessions.get(sessionId)
  if(policy&&!session)throw Error('会话不可用')
  if(fs.processPath(file)!==original.filePath || (expectedKey!==undefined && (file.targetKey??fs.processPath(file))!==expectedKey))throw Error('原稿位置已变化')
  try{await fs.deleteFile(file,{version},undefined,policy?.resolve({session}))}catch{}
  const remains=await fs.stat(file).catch(e=>{if(e.code!=='FS_NOT_FOUND')throw e})
  if(remains)throw Error('新旧文件都在，请核对 '+path+' 和 '+destination)
  if((await readCopy()).version!==saved.version)throw Error('改名结果待核对 '+destination)
  return saved
}

export function namedPath(folder,name,extension){
  if(typeof name!=='string'||typeof folder!=='string'||!/^\.(md|txt)$/i.test(extension)||
     folder && folder.split('/').some(s=>!s||s.startsWith('.')||/[\\:\x00-\x1f]/.test(s)))throw Error('请选择工作区文件夹')
  let base=name.trim()
  if(base.toLowerCase().endsWith(extension.toLowerCase()))base=base.slice(0,-extension.length)
  if(!base||base.startsWith('.')||/[. ]$|[<>:"/\\|?*\x00-\x1f]|\.(md|txt)$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base))
    throw Error('请输入有效的文稿名称，无需路径或重复后缀')
  return (folder?folder+'/':'')+base+extension
}
