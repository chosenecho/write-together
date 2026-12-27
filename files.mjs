import {realpath,stat} from 'node:fs/promises'
import {isAbsolute,relative,basename,dirname,resolve} from 'node:path'

// Keep the original root string as the identity used by persisted rows and browser drafts.
async function primaryRoot(ctx,sessionId,signal){
  const scope=await ctx.workspaceFiles.scopeOf(sessionId,signal)
  const binding=Array.isArray(scope?.roots)&&scope.roots.length===1?scope.roots[0]:undefined
  const root=binding?.rootDir
  if(scope?.sessionId!==sessionId || binding?.host?.kind!=='local' ||
     typeof root!=='string'||!isAbsolute(root)||root.includes('\0'))
    throw Error('无法核对文稿工作区 (scope)，需要唯一的本机绝对目录')
  return root
}

const same=(a,b)=>typeof b==='string'&&isAbsolute(b)&&relative(a,b)===''
function inside(dir,file){
  const rel=relative(dir,file)
  return !!rel&&!isAbsolute(rel)&&rel.split(/[\\/]/)[0]!=='..'
}
const unavailable=()=>Object.assign(Error('文稿工作区已切换或目录不可用 (scope)'),{code:'WRITING_ROOT_UNAVAILABLE'})
function policyFor(ctx,sid){
  const service=ctx.get?ctx.get('sandboxPolicy'):ctx.sandboxPolicy
  if(!service)return
  const session=ctx.sessions?.get(sid)
  if(!session)throw Error('session')
  return service.resolve({session})
}
function resources(ctx,sid){
  const registry=ctx.get?ctx.get('workspaceRegistry'):ctx.workspaceRegistry
  // Only hosts without a registry use the legacy single-root contract.
  if(registry==null)return
  try{
    const id=registry.resolveBySession(sid)?.defaultEnvironmentId
    const entries=id&&registry.environments.get(id)?.resources
    return Array.isArray(entries)?entries:[]
  }catch{return []}
}
function allowed(ctx,sid,primary,path,policy){
  return (!policy?.sessionId||policy.sessionId===sid)&&
    (!policy?.workspaceRoot||same(primary,policy.workspaceRoot))&&
    policy?.additionalWritableRoots?.some(r=>same(path,r))&&
    resources(ctx,sid)?.some(r=>r.kind==='dir'&&r.path===path)
}
export async function workspaceRoots(ctx,sid,signal){
  return (await workspaceScope(ctx,sid,signal)).roots
}
export async function workspaceScope(ctx,sid,signal){
  const anchor=await primaryRoot(ctx,sid,signal),roots=[]
  const entries=resources(ctx,sid)
  if(entries===undefined)return {anchor,roots:[anchor]}
  if(!entries.length)return {anchor,roots}
  if(entries.some(r=>r?.kind==='dir'&&same(anchor,r.path)))roots.push(anchor)
  // Only inspect paths named by this session's environment. Private grants are not a catalog.
  try{
    const policy=policyFor(ctx,sid)
    for(const entry of entries){
      const path=entry?.path
      if(entry?.kind!=='dir'||typeof path!=='string'||!isAbsolute(path)||roots.some(r=>same(r,path))||
        !allowed(ctx,sid,anchor,path,policy))continue
      try{
        if(same(path,await realpath(path))&&(await stat(path)).isDirectory()&&
          allowed(ctx,sid,anchor,path,policyFor(ctx,sid)))roots.push(path)
      }catch{}
    }
  }catch{ /* No additional grants. */ }
  if(await primaryRoot(ctx,sid,signal)!==anchor)throw unavailable()
  const current=resources(ctx,sid)
  return {anchor,roots:roots.filter(path=>current?.some(r=>r?.kind==='dir'&&same(path,r.path)))}
}
export async function workspaceRoot(ctx,sid,expected,signal,anchor){
  const {roots,anchor:primary}=await workspaceScope(ctx,sid,signal)
  if(anchor!==undefined&&primary!==anchor||!roots.includes(expected??primary))throw unavailable()
  return expected??primary
}
export function location(roots,root,path,existing=false){
  const absolute=typeof path==='string'&&isAbsolute(path)
  if(typeof path==='string'&&path.split(/[\\/]/).includes('..'))throw unavailable()
  const matches=absolute?roots.filter(r=>{
    const local=relative(r,path)
    return local&&!isAbsolute(local)&&!local.split(/[\\/]/).includes('..')
  }):roots
  const selected=root===undefined?matches:matches.filter(r=>same(r,root))
  if(selected.length!==1)throw Error('请明确工作区目录 root 和文稿路径 path')
  root=selected[0]
  if(absolute)path=relative(root,path).replaceAll('\\','/')
  // Only an explicitly located read may disambiguate an existing child file.
  if(typeof path==='string'){
    const parts=path.split(/[\\/]/).filter(part=>part&&part!=='.')
    if(!existing&&parts.length>1&&roots.some(r=>r!==root&&basename(r).toLowerCase()===parts[0].toLowerCase()))throw unavailable()
    if(roots.length>1)path=parts.join('/')
  }
  return {root,path}
}
export function writePolicy(ctx,sid,root,primary){
  const policy=policyFor(ctx,sid)
  const entries=resources(ctx,sid)
  if(policy?.mode==='read-only')throw Object.assign(Error('只读工作区，未写入 (denied)'),{code:'WRITING_READ_ONLY'})
  if(policy?.sessionId&&policy.sessionId!==sid||policy?.workspaceRoot&&!same(primary,policy.workspaceRoot))throw unavailable()
  if(entries&&!entries.some(r=>r.kind==='dir'&&same(root,r.path)))throw unavailable()
  if(root!==primary&&!allowed(ctx,sid,primary,root,policy))throw unavailable()
  return policy
}

const limit = 1024 * 1024
const manuscript = /\.(md|txt)$/i

async function listDrafts(fs, root, detailed, nested) {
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
        if(nested.length&&nested.some(dir=>same(dir,fs.processPath(child))))continue
        folders.push({target:child,prefix:prefix+name+'/'})
      } else if (type === 'file' && manuscript.test(name) && !(size > limit)) {
        paths.push(prefix+name)
      }
    }
  }
  return detailed?{paths,directories,partial}:{paths}
}

export async function document(ctx, {sessionId, action, path, text, version, signal, expectedRoot, expectedKey, anchor}) {
  const {roots,anchor:primary}=await workspaceScope(ctx,sessionId,signal)
  const workspaceId=expectedRoot??primary
  if(!roots.includes(workspaceId)||anchor!==undefined&&anchor!==primary)throw unavailable()
  const nested=[...new Set([...roots,primary])].filter(dir=>inside(workspaceId,dir))
  if (action === 'list'||action==='catalog') return listDrafts(ctx.fs,await ctx.fs.resolve(workspaceId),action==='catalog',nested)
  if (typeof path !== 'string' || !manuscript.test(path) ||
      /[\x00-\x1f:]/.test(path.replace(/^[a-z]:[\\/]/i, '/')) ||
      path.split(/[\\/]/).includes('..')) throw Error('path')
  const fs = ctx.fs
  const root = await fs.resolve(workspaceId)
  const file = await fs.resolve(path, {cwd:workspaceId})
  if(expectedKey!==undefined && (file.targetKey??fs.processPath(file))!==expectedKey)throw Error('文稿位置已变化')
  if (!fs.contains(root, file) || !/\.(md|txt)$/i.test(fs.processPath(file))) throw Error('path')
  // A nested directory has a single owner even when its parent is also registered.
  if(nested.some(dir=>inside(dir,fs.processPath(file))))throw unavailable()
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
  // Include configured but temporarily unavailable folders in the prefix check.
  // Never create A/B-extra/file when the grant for sibling B-extra disappears.
  if (action === 'create') {
    const parts=relative(workspaceId,fs.processPath(file)).split(/[\\/]/)
    if(parts.length>1&&[{kind:'dir',path:primary},...(resources(ctx,sessionId)??[])].some(r=>r.kind==='dir'&&
      !same(workspaceId,r.path)&&basename(r.path).toLowerCase()===parts[0].toLowerCase()))throw unavailable()
    // Some providers surface a generic write failure on collision.
    // The atomic createIfAbsent guard below still handles races.
    const existing = await fs.stat(file).catch(e=>{
      if (e.code !== 'FS_NOT_FOUND') throw e
    })
    if (existing) throw Object.assign(Error('exists'),{code:'FS_ALREADY_EXISTS'})
  }
  const intent = action === 'create' ? {kind:'createIfAbsent'} : {kind:'replaceIfVersion',version}
  await workspaceRoot(ctx,sessionId,workspaceId,signal,primary)
  const policy=writePolicy(ctx,sessionId,workspaceId,primary)
  signal?.throwIfAborted()
  const saved = await fs.writeText(file,text,intent,signal,policy)
  return {version:saved.version,workspaceId,filePath:fs.processPath(file)}
}

// DSH moveFile normalizes text. Publish the exact UTF-8 bytes and verify the new
// version before asking the provider to remove only the observed old version.
export async function renameFile(ctx,sessionId,path,destination,version,expectedRoot,expectedKey,destinationKey,expectedAnchor){
  const anchor=expectedAnchor??await primaryRoot(ctx,sessionId)
  if(dirname(resolve(expectedRoot??anchor,path))!==dirname(resolve(expectedRoot??anchor,destination)))throw Error('仅支持同目录重命名')
  const original=await document(ctx,{sessionId,anchor,action:'read',path,expectedRoot,expectedKey})
  const target={sessionId,anchor,path:destination,expectedRoot:original.workspaceId,expectedKey:destinationKey}
  const readCopy=()=>document(ctx,{...target,action:'read'})
  if(original.version!==version)throw Error('原稿版本已变化，请重新核对')
  const saved=await document(ctx,{...target,action:'create',text:original.text})
  const copy=await readCopy()
  if(copy.version!==saved.version || copy.text!==original.text)throw Error('新文件待核对，原稿未删除')
  const {fs}=ctx
  if(copy.filePath!==saved.filePath)throw Error('副本位置已变化')
  const file=await fs.resolve(path,{cwd:original.workspaceId})
  await workspaceRoot(ctx,sessionId,original.workspaceId,undefined,anchor)
  const policy=writePolicy(ctx,sessionId,original.workspaceId,anchor)
  if(fs.processPath(file)!==original.filePath || (expectedKey!==undefined && (file.targetKey??fs.processPath(file))!==expectedKey))throw Error('原稿位置已变化')
  try{await fs.deleteFile(file,{version},undefined,policy)}catch{}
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
