import {serialize,deserialize} from 'node:v8'
import {promisify} from 'node:util'
import {zstdCompress,zstdDecompressSync} from 'node:zlib'
import {hash,randomUUID} from 'node:crypto'
import {mkdir,readFile,unlink,writeFile} from 'node:fs/promises'
import {join,isAbsolute,relative} from 'node:path'
import {tmpdir} from 'node:os'
import {createEditor,untitled,copySuffix} from './editor.mjs'
import {document,localRoot,namedPath,renameFile} from './files.mjs'

// Keep one copy of a revision shared by successive full replacements.
const compress=promisify(zstdCompress)
const discard=file=>file && unlink(file).catch(()=>{})
async function packHistory({history,cursor,blockedTurn}){
  const ids=new Map()
  function intern(text){
    if(!ids.has(text))ids.set(text,ids.size)
    return ids.get(text)
  }
  const steps=history.map(({turnId,writes})=>({turnId,writes:writes.map(edits=>
    edits.map(({start,before,after})=>[start,intern(before),intern(after)]))}))
  return compress(serialize({steps,cursor,blockedTurn,texts:[...ids.keys()]}))
}
function unpackHistory(data){
  const {steps,cursor,blockedTurn,texts}=deserialize(zstdDecompressSync(data))
  const history=steps.map(({turnId,writes})=>({turnId,writes:writes.map(edits=>
    edits.map(([start,a,b])=>({start,before:texts[a],after:texts[b]})))}))
  return {history,cursor,blockedTurn}
}

// Match workspace names before basenames. Keep same-title matches together
// so a duplicate can never be resolved by whichever tab happens to be focused.
async function resolveAssignment(documents,a,load){
  const open=documents.filter(d=>!d.hidden)
  const names=new Map()
  for(const d of open){
    const path=d.path.replaceAll('\\','/')
    for(const name of [path,path.split('/').pop()]){
      for(const alias of [name,name.replace(/\.(md|txt)$/i,'')]){
        if(!alias)continue
        if(!names.has(alias))names.set(alias,new Set())
        names.get(alias).add(d.id)
      }
    }
  }
  // Replacement prose and quoted manuscript titles are data, even when they contain verbs.
  const request=a.text.replaceAll('\\','/')
    .replace(/(加上|添加|插入|追加|写入|改成|改为|换成|替换为|正文是)[：:\s]*(?:“[^”]*”|「[^」]*」|"[^"]*")/gu,'$1 ')
    .replace(/(?:把|将)\s*(?:“[^”]*”|「[^」]*」|"[^"]*")\s*(?=写入|插入|追加|加到)/gu,' ')
  const editing=/(修改|改写|只改|润色|改成|改为|改一下|补充|追加|加上|另加|插入|写入|添加|换成|替换|重写|改动|撤销|重做|关闭|续写|编辑|删掉|删除|改|edit|revise|rewrite|append|undo|redo)/i
  const reference=/(参考|借鉴|模仿|参照|对照|reference)/i
  const clauseBreak=/[，。；！？,;!?\n]|但是?|不过|然而|可是/u
  // Offsets refer to the original request, including punctuation and turns
  // such as “只改甲但乙不要改”. Call with title contents masked.
  function mapClauses(input,visit){
    let start=0
    return input.split(new RegExp('('+clauseBreak.source+')','u')).map((part,i)=>{
      const offset=start
      start+=part.length
      return i%2?part:visit(part,offset)
    }).join('')
  }
  // “给修改建议” asks for feedback. “把修改建议写入…” still contains an
  // independent writing instruction after removing the noun phrase.
  const advice=/(?:修改|改进|改写|润色|编辑|修订)(?:的)?(?:建议|意见)(?!书)|(?:怎么|怎样|如何)(?:修改|改写|改动|改|润色|重写)|(?:提(?:出)?|给(?:出)?|提供|列出|想听|需要|征求|写)(?:几|一些|[一二三四五六七八九十两\d]+)?(?:条|点|个)?(?:建议|意见)(?!书)/gu
  const withoutAdvice=s=>s.replace(advice,' ')
  function feedbackOnly(s){
    const remaining=withoutAdvice(s)
    return remaining!==s&&!editing.test(remaining)
  }
  // A comparison may follow arbitrary politeness or a separate edit. Mask
  // title contents at their original offsets before finding the boundaries.
  const comparison=/比较|对比|\bcompare\b/iu
  // Use one vocabulary for standalone edits and edits after a comparison.
  const thenEdit=new RegExp('(?:然后|随后|接着|之后|再|并且?|(?<![最先前]|'+editing.source+')后)\\s*(?=请|只|仅|帮我|把|将|对|在|'+editing.source+')','igu')
  const instructions=request.replace(/《[^》\n]+》/gu,title=>' '.repeat(title.length))
  const compare=comparison.test(instructions)
  // A second clause may still describe material (“但又删掉的段落”).
  // Check the action's grammatical role on both sides of a comparison.
  const edits=new RegExp(editing.source,'igu')
  function requestedEdit(s){
    const verbs=withoutAdvice(s)
    for(const v of verbs.matchAll(edits)){
      if(!/^(?:过|后)?[的了]/u.test(verbs.slice(v.index+v[0].length)))return true
    }
    return false
  }
  const aliases=[...names].sort(([x],[y])=>y.length-x.length)
  // Apply identical path, quotation and overlap rules before and after filtering.
  function* mentions(text,used=[]){
    for(const [alias,ids] of aliases){
      let pos=-1
      while((pos=text.indexOf(alias,pos+1))>=0){
        const end=pos+alias.length
        if(used.some(([l,r])=>pos<r&&end>l))continue
        const before=text.slice(0,pos),after=text.slice(end)
        const prefix=before.split(clauseBreak).pop().replace(/[《「“"\s]+$/u,'')
        const suffix=after.replace(/^[》」”"\s]+/u,'')
        const quoted=/[《「“"]$/.test(before)&&/^[》」”"]/.test(after)
        const direct=/(?:改|修改|改写|润色|编辑|撤销|重做|关闭|续写|重写|只在|把|将|给|在|edit|revise|append to)(?:一下|一篇)?$/iu.test(prefix)
        if(!quoted&&!direct&&!/\.(md|txt)$/i.test(alias)&&!alias.includes('/'))continue
        if(!quoted&&/[\w./-]/.test(before.at(-1)??'')&&/^[\w.]/.test(alias))continue
        if(!quoted&&/^[\w./-]/.test(after)&&/[\w.]$/.test(alias))continue
        used.push([pos,end])
        yield {alias,ids,pos,end,before,after,prefix,suffix,quoted,direct}
      }
    }
  }
  const described=new Set()
  const text=compare?mapClauses(instructions,(plain,offset)=>{
    const clause=request.slice(offset,offset+plain.length)
    const match=comparison.exec(plain)
    if(!match)return editing.test(withoutAdvice(plain))&&!requestedEdit(plain)?' ':clause
    const mentioned=[...mentions(clause)]
    const before=plain.slice(0,match.index)
    const start=match.index+match[0].length
    // A single subject can carry into a later edit with an omitted object.
    // Keep it separate so “《乙》的结尾比较长，只改《甲》” never grants both.
    if(match[0]==='比较'&&!editing.test(plain)&&!reference.test(plain)&&
       !comparison.test(plain.slice(start))&&plain.slice(start).trim()&&
       !clause.slice(start).includes('《')&&mentioned.length===1&&mentioned[0].end<=match.index){
      if(requestedEdit(instructions.slice(offset+plain.length))){
        described.add(mentioned[0].alias)
        return ' '
      }
    }
    // In “把《稿》里比较长的段落删掉”, 比较 qualifies the object of an edit.
    // Require an object before 比较 and no title or edit in the qualifier.
    const attr=plain.indexOf('的',start)
    if(match[0]==='比较'&&attr>start&&/(?:把|将|中|里)/u.test(before)&&
       !clause.slice(start,attr).includes('《')&&!editing.test(plain.slice(start,attr))&&
       editing.test(withoutAdvice(plain.slice(attr+1))))return clause
    const keep=requestedEdit(before)?clause.slice(0,match.index):''
    for(const next of plain.slice(start).matchAll(thenEdit)){
      const from=start+next.index+next[0].length
      if(!requestedEdit(plain.slice(from)))continue
      return keep+' '+clause.slice(from)
    }
    return keep+' '
  }):request
  // Preserve offsets so intent and title matching use the same denial spans.
  const directive=text.replace(/《[^》\n]+》/gu,title=>'《'+' '.repeat(title.length-2)+'》')
  const deny=/(?:不(?:需要|要|用|必|许|能|想)?|别|勿|禁止)\s*(?:再|去|直接)?\s*/u
  const action='(?:'+editing.source+'|动)(?:一下)?'
  const negation=deny.source+action
  const selection=/(?:这一?[段句]话?|选中(?:的)?(?:片段|内容|文字)?|引用(?:的)?(?:片段|内容|文字)?)/u
  const object='(?:'+selection.source+'|正文|原文|原稿|文稿|文件|标题)'
  const excluded=new RegExp([
    deny.source+'(?:在|往|向|给|把|将|对).*?'+action,
    object+'\\s*(?:请|先)?\\s*'+negation,
    negation
  ].join('|'),'iu')
  // A denial covers coordinated actions in the same clause, never a later
  // explicit “只改…” or a separately requested edit in another clause.
  const restart=new RegExp('(?:只|仅)\\s*(?='+editing.source+'|把|将|在|对)','iu')
  const denied=[]
  const remaining=mapClauses(directive,(clause,offset)=>{
    const match=excluded.exec(clause)
    if(!match)return clause
    const before=clause.slice(0,match.index)
    const from=editing.test(withoutAdvice(before))?match.index:0
    const after=match.index+match[0].length
    const next=restart.exec(clause.slice(after))
    const end=next?after+next.index:clause.length
    const span=clause.slice(from,end)
    denied.push({start:offset+from,end:offset+end,span})
    return clause.slice(0,from)+' '+clause.slice(end)
  })
  const hasDenial=denied.length>0
  const bodyDenied=denied.some(({span})=>!span.includes('《')&&/正文|原文|原稿|文稿|文件/.test(span))
  const selectionDenied=denied.some(({span})=>selection.test(span))
  const intent=withoutAdvice(remaining)
  const affirmative=editing.test(intent)
  const titleEdit=bodyDenied&&intent.split(clauseBreak).some(clause=>{
    const title=clause.lastIndexOf('标题')
    if(title<0)return false
    const before=clause.slice(0,title)
    return editing.test(before.split(reference).at(-1))||!reference.test(before)&&editing.test(clause.slice(title+2))
  })
  const discussion=/(?:只|仅)(?:讨论|比较|对比|聊聊)|do not edit/i.test(instructions)
  // Protect existing manuscripts independently of a separate, explicit
  // commission. A tool's separate flag alone never grants this permission.
  // This exception only covers two complete clauses. In particular, a
  // prefix such as “另写一篇” may be followed by a refusal or a question.
  const preserve=/^(?:请)?(?:(?:原稿|正文|原文|当前稿|《[^《》\n]+》)\s*(?:不要|别)(?:修改|改动|改|动)|(?:不要|别)(?:修改|改动|改|动)\s*(?:原稿|正文|原文|当前稿|《[^《》\n]+》))$/u
  const commission=/^(?:请)?(?:帮我)?(?:再写一篇|另(?:外)?写一篇|另起一篇|单独写一篇)\s*(?:《[^《》\n]+》)?\s*(?:并保存)?[。.!！]?$/u
  const clauses=request.trim().split(/[，,；;。]\s*(?=.)/u)
  const newOnly=hasDenial&&!discussion&&!compare&&!affirmative&&clauses.length===2&&
    preserve.test(clauses[0].trim())&&commission.test(clauses[1].trim())
  const readOnly=discussion||/不要改稿/i.test(instructions)
    ||bodyDenied&&!titleEdit
    ||(compare||hasDenial||intent!==remaining)&&!affirmative
  const targets=new Set(),sources=new Set(),used=[]
  let unclear=a.ambiguous
  const quoted=new Set(a.quotes.map(q=>q.id))
  const example=/参考[^/\n]*?版的语气，只改[^/\n]*?版这一段/u.exec(text)
  // Resolve full paths first. The example itself must not match a short title.
  let explicitPath,namedTwin=false
  if(example)used.push([example.index,example.index+example[0].length])
  for(const {alias,ids,pos,end,before,after,prefix,suffix,quoted,direct} of mentions(text,used)){
    // A trailing role belongs to this mention, never to a later title or clause.
    const role=suffix.replace(/^(?:中?的|中)?(?:第?[一二三四五六七八九十百\d]+[段章节句]话?|开头|结尾|片段|这段|这句|语气|写法|风格)\s*/u,'')
    const trailing=/^[，,：:]?[ \t]*(?:仅|只)?(?:供参考|(?:作|当)为?(?:参考|例子?|范例|示例)|为例)/u.test(role)
    const commentary=feedbackOnly(prefix+' '+suffix.split(clauseBreak,1)[0])
    const source=reference.test(prefix)&&!direct||trailing||denied.some(d=>d.start<=pos&&pos<d.end)||commentary
    if(!source&&!affirmative&&!direct)continue
    if(!source&&ids.size>1)unclear=true
    if(!source&&alias.includes('/')&&(example||a.quotes.length)){
      const leaf=alias.split('/').at(-1)
      if(names.get(leaf)?.size>1)namedTwin=true
      const full=quoted||(direct||!before||/[\s，。；,;]$/u.test(before))&&
        (!after||/^[\s，。；,;]/u.test(after)||!example&&/^(这一段|的)/u.test(after))
      if(full&&/\.(md|txt)$/i.test(leaf))explicitPath=alias
    }
    for(const id of ids)(source?sources:targets).add(id)
  }
  if(!targets.size&&affirmative){
    for(const name of described){
      const ids=names.get(name)
      if(ids?.size!==1){unclear=true;continue}
      const [id]=ids
      if(sources.has(id))unclear=true
      else targets.add(id)
    }
    if(targets.size>1)unclear=true
  }
  if(example||namedTwin){
    const refs=open.filter(d=>quoted.has(d.id)).map(d=>{
      const parts=d.path.replaceAll('\\','/').split('/')
      return {id:d.id,dir:parts.at(-2),name:parts.at(-1)}
    })
    if(a.quotes.length>2||refs.length!==a.quotes.length)unclear=true
    if(explicitPath){
      const [id]=targets,parts=explicitPath.split('/'),dir=parts.at(-2)
      if(targets.size!==1||sources.has(id))unclear=true
      if(example){
        const role='版的语气，只改'+dir+'版这一段'
        if(!dir||!example[0].endsWith(role)||example[0]==='参考'+dir+role||
           text.replace(role,'').includes('版这一段'))unclear=true
        for(const ref of refs)if(ref.id!==id){
          if(!ref.dir||ref.name!==parts.at(-1)||example[0]!=='参考'+ref.dir+role)unclear=true
          sources.add(ref.id)
        }
      }
    }else if(example&&!unclear&&refs.length===2&&!targets.size&&!sources.size){
      for(const [source,target] of [refs,refs.toReversed()]){
        if(source.dir&&target.dir&&source.dir!==target.dir&&source.name===target.name&&
           text.trim()==='参考'+source.dir+'版的语气，只改'+target.dir+'版这一段。'){
          sources.add(source.id)
          targets.add(target.id)
        }
      }
      if(targets.size!==1)unclear=true
    }else unclear=true
    if(!unclear)for(const q of a.quotes){
      const book=await load(q.id)
      if(q.revision!==book.revision||q.end<=q.start||q.end>book.m.snapshot().text.length)unclear=true
    }
  }
  const quoteSource=/(?:这段|这句|选中片段|引用)[，, ]*(?:仅|只)?(?:供参考|作为?参考|为例)|(?:参考|借鉴|参照|模仿)(?:这段|这句|选中|引用)/u.test(text)
  if(quoteSource&&quoted.size===1&&!targets.size)sources.add([...quoted][0])
  const passage=(selection.test(intent)||/this (selection|passage)/i.test(intent))&&!quoteSource
    &&(!reference.test(text)||sources.size&&/(?:修改|改|润色|重写)(?:一下)?这[段句]/u.test(intent))
  if(!targets.size&&quoted.size&&passage&&affirmative){
    if(quoted.size>1)unclear=true
    else targets.add([...quoted][0])
  }
  const fallback=a.id===undefined&&open.length===1?open[0].id:a.id
  // Neither a discarded comparison nor a protected passage in a named
  // manuscript authorizes an implicit edit of a different, active manuscript.
  // Passage-level protection cannot be enforced by a whole-file write.
  if(affirmative&&!targets.size&&!readOnly&&!/当前稿/u.test(intent)&&
     (/《[^》]+》/u.test(request)||!mentions(request).next().done))unclear=true
  if(!targets.size&&fallback&&!sources.has(fallback)&&quoted.size===1&&selectionDenied&&/(?:修改|改|润色|重写)当前稿/u.test(intent))
    targets.add(fallback)
  const single=targets.size===1?[...targets][0]:undefined
  const id=single??a.current??fallback
  if(!targets.size&&sources.has(id)&&!readOnly)unclear=true
  if(!targets.size&&quoted.size>1&&!readOnly){
    // A reference alone cannot disambiguate two quoted drafts with the same filename.
    const files=documents.filter(d=>quoted.has(d.id)).map(d=>d.path.split(/[\\/]/).at(-1))
    if(!reference.test(text)||quoted.size===2&&files.length===2&&files[0]===files[1])unclear=true
  }
  const referenceOnly=(sources.size>0||quoteSource)&&!affirmative&&!/另存|保存|复制|命名|起草|写一/.test(text)
  return {target:unclear||targets.size>1?null:id,targets,sources,unclear,newOnly,readOnly:readOnly||referenceOnly}
}

const namingPrompt='请为文稿起一个具体名称，不要使用“未命名”。无法确定名称时请询问用户。'
const nameRequired=()=>({success:false,saved:false,needs_name:true,error:namingPrompt})
const blocked='输入尚未同步，已暂停相关读写'
const saveBinding=(b,path,key)=>hash('sha256',JSON.stringify([b.record,b.root,path,key]))
const savedBytes=(format,text)=>format.bom+text.replace(/\n/g,format.eol)
const knownVersion=v=>typeof v==='string'&&v.length>0
const stale=()=>Object.assign(Error('文件已存在或版本已变化，未覆盖。请核对草稿。'),{code:'FS_STALE_VERSION'})
const visible=b=>{
  const panes=[...b.views.values()].filter(v=>v.visible && v.revision===b.revision)
  return panes.length===1?panes[0]:undefined
}
function serial(b,fn){
  b.operations++
  const result=b.tail.then(fn).finally(()=>{b.operations--})
  b.tail=result.catch(()=>{})
  return result
}

export class Manuscripts {
  instance=randomUUID()
  books=new Map()
  // Keep the original session row intact for clients without document addressing.
  // Explicit document rows live in the same domain but never substitute for a DSH session ID.
  opening=new Map()
  documentPrefix(sid){return 'doc:'+JSON.stringify(sid)+':'}
  recordKey(sid,documentId){
    if(documentId===undefined)return sid
    if(typeof documentId!=='string'||!/^[0-9a-f-]{36}$/.test(documentId))throw Error('无效文稿标识')
    return this.documentPrefix(sid)+documentId
  }
  async openDocument(sid,path){
    const root=await this.scope(sid)
    if(typeof path!=='string'||!path)throw Error('文稿路径无效')
    // Validate the caller's path before coalescing aliases or accessing persisted drafts.
    const disk=await document(this.ctx,{sessionId:sid,action:'read',path})
    const key=await this.target(root,path), slot=JSON.stringify([sid,root,key])
    if(this.opening.has(slot))return this.opening.get(slot)
    const work=this.bindDocument(sid,root,path,key,disk.version)
    this.opening.set(slot,work)
    try{return await work}finally{this.opening.delete(slot)}
  }
  async bindDocument(sid,root,path,key,version){
    // 0.4.0 can have an uncommitted recovery candidate for the same file.
    // Reuse that live slot (documentId omitted) instead of forking a clean disk copy.
    const prefix=this.documentPrefix(sid)
    for(const [record,row] of this.table.entries()){
      if(record!==sid&&!record.startsWith(prefix))continue
      if(row.root!==root||!row.pending||!['rename','initial'].includes(row.operation))continue
      if(await this.target(root,row.pending)!==key)continue
      const b=await this.load(sid,record===sid?undefined:record.slice(prefix.length))
      if(b.key===key)return this.frame(b)
    }
    const primary=this.table.get(sid)
    if(primary?.root===root && primary.path && await this.target(root,primary.path)===key){
      const b=await this.load(sid)
      if(b.key!==key)throw stale()
      return this.frame(b)
    }
    for(const record of this.table.keys()){
      if(!record.startsWith(prefix))continue
      const row=this.table.get(record)
      if(row?.root!==root||!row.path||row.fresh)continue
      if(row.path!==path){
        // A missing unrelated file must not keep other manuscripts from opening.
        const target=await this.target(root,row.path).catch(e=>{
          if(e.code!=='FS_NOT_FOUND')throw e
        })
        if(target!==key)continue
      }
      const b=await this.load(sid,record.slice(prefix.length))
      if(b.key!==key)throw stale()
      return this.frame(b)
    }
    if(await this.scope(sid)!==root)throw stale()
    const documentId=randomUUID(), record=this.recordKey(sid,documentId)
    await this.table.put(record,{root,path,version,revision:randomUUID(),hidden:false})
    const b=await this.load(sid,documentId)
    if(b.key!==key)throw stale()
    return this.frame(b)
  }
  // Serialize name allocation, including provisional names held by blank pages.
  names=Promise.resolve()
  allocate(fn){
    const result=this.names.then(fn)
    this.names=result.catch(()=>{})
    return result
  }
  async available(root,path,automatic,except){
    const fs=this.ctx.fs
    if(typeof path!=='string'||!/[.](md|txt)$/i.test(path)||path.split(/[\\/]/).includes('..')||
       !fs.contains(await fs.resolve(root),await fs.resolve(path,{cwd:root})))throw Error('请使用工作区内的文稿名称')
    const bare=path.replace(/\.(md|txt)$/i,''),ext=path.slice(bare.length)
    const base=automatic&&except?bare.replace(/ \(\d+\)$/,''):bare
    for(let n=1;n<=10000;n++){
      const candidate=n===1?path:base+' ('+n+')'+ext
      const key=await this.target(root,candidate)
      const exists=await this.ctx.fs.stat(await this.ctx.fs.resolve(candidate,{cwd:root})).catch(e=>{
        if(e.code!=='FS_NOT_FOUND')throw e
      })
      if(exists||this.locks.has(key))continue
      let reserved=false
      for(const [record,row] of this.table.entries()){
        if(row.root===root && row.fresh && record!==except && (!row.hidden||row.draft!==undefined)
           && await this.target(root,row.path)===key){reserved=true;break}
      }
      if(!reserved){
        if(n>1&&!automatic)throw Error('已有同名文稿，可用名称 '+candidate.split('/').pop())
        return candidate
      }
    }
    throw Error('请选择其他名称')
  }
  async blank(sid,a){
    const root=await this.scope(sid)
    const automatic=a.name===undefined
    const path=await this.available(root,namedPath(a.folder??'',a.name??(a.locale==='en'?'Untitled':'未命名'),a.extension??'.md'),automatic)
    const id=randomUUID()
    await this.table.put(this.recordKey(sid,id),{root,path,version:'',revision:randomUUID(),hidden:false,fresh:true,automatic,pristine:true})
    return this.frame(await this.load(sid,id))
  }
  async initial(b,proposed){
    const s=b.m.snapshot()
    if(b.unconfirmed)throw Error('请先核对首次保存结果 '+b.unconfirmed)
    if(untitled(proposed??s.path))throw Error(namingPrompt)
    const path=await this.available(b.root,proposed??s.path,false,b.record)
    const text=s.bom+s.text.replace(/\n/g,s.eol)
    b.operation='initial'
    b.intentHash=hash('sha256',text)
    await this.persist(b,path)
    let saved
    try{saved=await this.createVerified(b,path,text)}
    catch(e){
      b.review=true
      if(!b.unconfirmed)b.operation=undefined
      await this.persist(b)
      throw e
    }
    b.m.set({...saved,path,dirty:false,fresh:false,error:false,saveError:null,status:'已保存'})
    b.operation=undefined
    b.key=await this.target(b.root,path)
  }
  async createVerified(b,path,text){
    const data={sessionId:b.sid,path,signal:b.signal}
    if(await this.scope(b.sid)!==b.root)throw stale()
    if(typeof path!=='string'||!/[.](md|txt)$/i.test(path)||path.split(/[\\/]/).includes('..')||
      !this.ctx.fs.contains(await this.ctx.fs.resolve(b.root),await this.ctx.fs.resolve(path,{cwd:b.root})))throw Error('文稿路径无效')
    this.checkTarget(b,await this.target(b.root,path))
    try{
      const result=await document(this.ctx,{...data,action:'create',text})
      const disk=await document(this.ctx,{...data,action:'read'})
      if(result.version!==disk.version||text!==disk.text)throw stale()
      return result
    }catch(e){
      if(e.code==='FS_ALREADY_EXISTS')throw Error('文件已存在，请选择其他名称')
      const target=await this.ctx.fs.resolve(path,{cwd:b.root})
      const exists=await this.ctx.fs.stat(target).catch(e=>e.code!=='FS_NOT_FOUND')
      if(exists)b.unconfirmed=path
      throw Error(exists?'保存结果待核对 '+path:'保存失败，请检查文件名、权限和大小')
    }
  }
  async fileAction(b,a,client){
    const {m}=b,s=m.snapshot(),rename=a.action==='rename'
    // Only an explicit copy of the verified conflict draft may supersede its stalled save.
    const save=b.unconfirmed&&b.pendingSave
    const rescue=save&&client&&a.action==='duplicate'&&!b.operation&&b.unconfirmed===s.path&&
      a.destination===undefined&&a.folder===undefined&&a.name===undefined&&
      s.dirty&&b.review&&knownVersion(s.version)&&s.version!==save.version&&
      hash('sha256',savedBytes(save,s.text))===save.digest
    if(!s.path||b.unconfirmed&&!rescue)throw Error('请先核对文件 '+(b.unconfirmed??''))
    const parts=s.path.replaceAll('\\','/').split('/'),leaf=parts.pop()
    const ext=s.fresh&&a.extension?a.extension:leaf.match(/\.(md|txt)$/i)[0]
    const folder=parts.join('/')
    if(rename && (s.nativeConflict||b.review&&!s.fresh))throw Error('请先核对冲突')
    if(!rename&&s.fresh)throw Error('请先保存新稿')
    if(rename && s.dirty&&!s.fresh&&!await m.save())throw Error(m.snapshot().status)
    const current=m.snapshot()
    const filename=namedPath('',a.name??(leaf.slice(0,-ext.length)+copySuffix(a.locale)),ext)
    const path=a.destination??(a.folder!==undefined&&(!rename||s.fresh)?namedPath(a.folder,filename,ext):
      (folder?folder+'/':'')+filename)
    if(rename&&untitled(path))throw Error(namingPrompt)
    if(rename && path===s.path)return {}
    if(rename && path.toLowerCase()===s.path.toLowerCase())throw Error('请勿只修改字母大小写')
    const dest=await this.available(b.root,path,!a.destination&&!rename&&a.name===undefined,b.record)
    if(s.fresh){
      b.automatic=false
      m.set({path:dest,status:'尚未创建文件 · '+dest})
      return {}
    }
    this.checkTarget(b,b.key)
    if(this.locks.has(b.key))throw Error('文件正在使用')
    const key=b.key
    this.locks.set(key,b)
    try{
      b.operation=a.action
      const original=await document(this.ctx,{sessionId:b.sid,action:'read',path:s.path})
      if((a.diskVersion!==undefined&&original.version!==a.diskVersion)||(original.version!==current.version&&!s.nativeConflict))throw stale()
      if(rescue&&(!knownVersion(original.version)||original.version===save.version||
         original.version!==(a.diskVersion??current.version)))throw stale()
      const raw=!rename&&s.dirty?savedBytes(rescue?save:s,s.text):original.text
      b.intentHash=hash('sha256',raw)
      await this.persist(b,dest)
      if(rename){
        const peers=[...this.active.values()].map(p=>p.book).filter(p=>p!==b&&p.key===key)
        if(peers.some(p=>p.operations||p.pending.size||p.m.snapshot().dirty||p.m.snapshot().version!==current.version))
          throw Error('其他窗口尚未同步，请核对后再改名')
        const saved=await renameFile(this.ctx,b.sid,s.path,dest,current.version)
        b.previous=s.path
        b.key=await this.target(b.root,dest)
        m.set({...saved,path:dest,status:'已重命名',error:false})
        for(const peer of peers){
          const draft=peer.m.snapshot()
          if(peer.key!==key||draft.dirty||draft.version!==current.version||peer.pending.size)continue
          peer.previous=draft.path
          peer.key=b.key
          peer.revision=randomUUID()
          peer.m.set({...saved,path:peer.root===b.root?dest:saved.filePath,status:'已重命名',error:false})
          try{await this.persist(peer)}catch{peer.m.set({error:true,status:'新位置待核对 '+dest})}
          this.publish(peer)
        }
      }else{
        if(rescue){
          const check=await document(this.ctx,{sessionId:b.sid,action:'read',path:s.path,version:original.version})
          if(!check.unchanged||b.pending.size||save.binding!==saveBinding(b,s.path,await this.target(b.root,s.path)))throw stale()
        }
        await this.createVerified(b,dest,raw)
        b.unconfirmed=dest
        const copy=await this.openDocument(b.sid,dest)
        if(s.dirty){
          m.set({dirty:false,version:undefined,nativeConflict:false})
          if(await m.refresh()===false||rescue&&m.snapshot().version!==original.version){
            m.set(s)
            throw Error('原稿待核对，副本已保存 '+dest)
          }
        }
        b.unconfirmed=undefined
        b.pendingSave=undefined
        m.set({status:'已另存为 '+dest,error:false})
        return {copyId:copy.documentId??'legacy',destination:dest}
      }
    }catch(e){
      if(rename && await this.ctx.fs.stat(await this.ctx.fs.resolve(dest,{cwd:b.root})).catch(err=>err.code!=='FS_NOT_FOUND'))b.unconfirmed=dest
      throw e
    }finally{
      this.locks.delete(key)
      if(!b.unconfirmed||rescue&&b.unconfirmed===s.path)b.operation=undefined
    }
    return {}
  }
  cold=new Map()
  packing=Promise.resolve()
  submissions=new Map()
  admissions=new Map()
  async admission(sid){
    const turn=this.turns.get(sid)
    const rpc=turn?.messages.at(-1)?.rpc??this.messages.get(sid)?.rpc
    if(!rpc)return
    const key=JSON.stringify([sid,rpc])
    if(this.submissions.has(key))return
    if(!this.admissions.has(key)){
      let release
      const done=new Promise(resolve=>{
        const timeout=setTimeout(resolve,900)
        release=()=>{clearTimeout(timeout);resolve()}
      }).finally(()=>this.admissions.delete(key))
      this.admissions.set(key,{done,release})
    }
    await this.admissions.get(key).done
  }
  messages=new Map()
  toolCalls=new Map()
  message(sid,data){
    const rpc=data?.source?.rpcId
    // Harness also emits user-role reminders without an originating submission.
    if(!rpc)return
    const text=Array.isArray(data?.content)?data.content.map(c=>c.text??'').join('\n'):String(data?.content??'')
    const quotes=[...text.matchAll(/\[(?:写作引用|Writing quote) ([a-f\d-]{36}|legacy) ([^\s]+) (\d+)-(\d+)\]/g)]
      .map(([,id,revision,start,end])=>({id,revision,start:+start,end:+end}))
    const message={rpc,quotes,text:text.split('\n').filter(l=>!/^\s*>/.test(l)).join('\n').slice(-4096)}
    const turn=this.turns.get(sid)
    if(turn){turn.messages.push(message);delete turn.current}
    else this.messages.set(sid,message)
  }
  assignment(sid){
    const turn=this.turns.get(sid)
    const messages=turn?.messages??[this.messages.get(sid)].filter(Boolean)
    const items=messages.map(msg=>this.submissions.get(JSON.stringify([sid,msg.rpc])))
    const latest=messages.at(-1),target=items.at(-1)
    const distinct=new Set(items.map(item=>item?.id))
    return {...target,ambiguous:distinct.size>1,quotes:latest?.quotes??[],text:latest?.text??'',current:turn?.current}
  }
  documentId(id){return !id||id==='legacy'?undefined:id}
  async route(sid,args,options){
    const key=options.id&&JSON.stringify([sid,options.id])
    if(key&&this.toolCalls.has(key))return this.toolCalls.get(key)
    const work=this.routeOnce(sid,args,options)
    if(key){
      this.toolCalls.set(key,work)
      if(this.toolCalls.size>128)this.toolCalls.delete(this.toolCalls.keys().next().value)
    }
    return work
  }
  async routeOnce(sid,args,options){
    await this.admission(sid)
    if(typeof args.path==='string'&&isAbsolute(args.path)&&['create','open','copy'].includes(args.action)){
      const root=await this.scope(sid)
      // Keep operational file_path absolute and public document names workspace-relative.
      const local=relative(root,args.path).replaceAll('\\','/')
      if(!local||isAbsolute(local)||local.split('/').includes('..'))throw Error('文稿必须位于当前工作区')
      args={...args,path:local}
    }
    const {action,path,text,document_id:specified}=args
    const {documents}=await this.request({sessionId:sid,action:'directory'})
    const turn=this.turns.get(sid)
    if(turn?.switched&&action!=='state')throw Error('文稿已关闭或切换，请确认目标')
    const a=this.assignment(sid)
    const load=id=>this.load(sid,this.documentId(id))
    const {target,targets,unclear,readOnly,newOnly}=await resolveAssignment(documents,a,load)
    const id=specified??target
    if(specified&&!documents.some(d=>d.id===specified))throw Error('无法确认文稿，请重新选择')
    const change=['undo','redo','copy','close','save'].includes(action)
    if(change&&targets.size&&id&&!targets.has(id))throw Error('请核对修改目标')
    const allowNew=action==='create'&&newOnly
    if((change||action==='create')&&(unclear||readOnly&&!allowNew))throw Error('请先确认文稿和修改意图')
    const summary=documents.filter(d=>!d.hidden||d.id===id).map(({id,path,dirty,fresh})=>({document_id:id,path,dirty,fresh}))
    const meta={active_document_id:target??null,
      ...(unclear&&{requires_clarification:true,notice:'无法确定修改哪篇。请直接在对话里用文件名和目录询问并结束本轮，不要继续调用工具。收到下一条消息后再处理。'}),
      documents:summary,references:a.quotes}
    if(action==='state'&&!id&&documents.length)return {success:true,...meta,status:'请确认目标文稿'}
    if(!id&&(change||action==='reveal')&&documents.length)throw Error('请先明确目标文稿')
    const run=(id,params)=>this.execute(sid,{...params,documentId:this.documentId(id)},options)
    const present=async(id,action)=>{
      const b=await load(id)
      if(action==='open')await this.execute(sid,{action:'snapshot',documentId:b.documentId},{client:true})
      await serial(b,async()=>{b.hidden=false;await this.persist(b);this.publish(b)})
      const result=await this.execute(sid,{action:'state',documentId:b.documentId})
      const primary=await this.load(sid)
      const candidates=[...primary.views.values()].filter(v=>!a.windowId||v.windowId===a.windowId)
      const view=candidates.length===1?candidates[0]:undefined
      let ok=false
      if(view)ok=await this.display(primary,view,action,undefined,undefined,id)
      if(turn)turn.current=id
      return {...result,document_id:id,visible:ok,...(!ok&&{displayFailed:true})}
    }
    if(action==='save'){
      if(!id||id!==target)throw Error('请确认要保存的文稿')
      if(typeof args.name!=='string'||!args.name.trim()||untitled(args.name))return nameRequired()
      if(args.text!==undefined||args.path!==undefined)throw Error('保存只需提供名称，不要传入正文或路径')
      const saved=await run(id,{action:'save',name:args.name,expected:a.revision})
      return {...saved,document_id:id}
    }
    if(action==='create'&&typeof text!=='string'&&(!path||untitled(path)))return nameRequired()
    if(action==='create'&&typeof text==='string'){
      const another=/再(?:帮我)?写(?:一|另)|另写|另一篇|另外写|另起|单独(?:新建|写)|新开|another (piece|article|story)|separate (piece|draft|file)/i.test(a.text)||
        (args.separate===true&&!a.pristine)
      if(id&&!another&&!newOnly){
        const b=await load(id)
        if(a.pristine||b.pristine){
          if(a.id&&a.id!==id)throw Error('请确认起稿目标')
          if(b.m.snapshot().fresh&&b.automatic&&(!path||untitled(path)))return nameRequired()
          const r=await run(id,{action:'compose',text,path,expected:a.revision})
          if(turn)turn.current=id
          return {...r,document_id:id}
        }
      }
      if(!path||untitled(path))return nameRequired()
      if(documents.length){
        const r=await this.allocate(async()=>{
          const root=await this.scope(sid)
          await this.createVerified({root,sid,signal:options.signal},path,text)
          return this.openDocument(sid,path)
        })
        return present(r.documentId??'legacy',action)
      }
    }
    if(action==='open'&&documents.length){
      const r=await this.openDocument(sid,path)
      return present(r.documentId??'legacy',action)
    }
    if(action==='copy'&&id){
      if(!path)throw Error('请提供副本名称')
      const r=await run(id,{action:'duplicate',destination:path})
      return present(r.copyId,action)
    }
    const result=await run(id,args)
    if(result.success && ['open','create'].includes(action)&&turn)turn.current=id??'legacy'
    return {...result,...(result.path&&{document_id:id??'legacy'}),...(action==='state'&&meta)}
  }
  async prepareNative(sid){
    if(this.has(sid))await this.load(sid)
    const prefix=this.documentPrefix(sid)
    for(const record of this.table.keys()){
      if(!record.startsWith(prefix))continue
      const row=this.table.get(record)
      if(!row.fresh&&(!row.hidden||row.draft!==undefined)&&!this.books.has(record))
        await this.load(sid,record.slice(prefix.length)).catch(()=>{})
    }
  }
  async guard(sid,files){
    await this.admission(sid)
    const a=this.assignment(sid)
    const {documents}=await this.request({sessionId:sid,action:'directory'})
    if(!documents.length)return
    const load=id=>this.load(sid,this.documentId(id))
    const {target:id,targets,sources,unclear,readOnly}=await resolveAssignment(documents,a,load)
    const root=await this.scope(sid)
    const multi=documents.filter(d=>!d.hidden).length>1
    for(const file of files){
      const matching=[]
      let oldName=false
      for(const d of documents){
        const row=this.table.get(this.recordKey(sid,this.documentId(d.id)))
        if(row.previous&&await this.target(root,row.previous)===file)oldName=true
        if(await this.target(root,d.path)===file)matching.push(d)
      }
      if(oldName&&!matching.some(d=>d.id===id))throw Error('文件名已变化，旧请求未写入。请用 state 核对同一 document_id 的新 file_path，重新读取并继续本次修改。')
      if(!matching.length)continue
      const d=matching[0]
      if(a.ambiguous)throw Error('多条消息指向不同文稿，请分别确认')
      if(unclear)throw Error('无法确定修改哪篇，请先确认')
      if(readOnly)throw Error('本次仅讨论或比较，请勿修改文稿')
      if(d.fresh||d.pending)throw Error('请先核对文稿的保存状态')
      if(sources.has(d.id)|| (targets.size?!targets.has(d.id):(multi||a.id===null)&&d.id!==id))
        throw Error('请明确目标文稿，不能改写参考稿')
      if(!targets.size&&a.quotes.length===1&&a.quotes[0].id!==d.id&&!sources.has(a.quotes[0].id)&&!/参考|借鉴|reference/i.test(a.text))
        throw Error('请确认要修改引用来源还是当前稿')
      const source=await load(d.id)
      for(const q of a.quotes.filter(q=>q.id===d.id)){
        if(q.revision===source.revision)continue
        const prior=source.quotations?.get(JSON.stringify([q.revision,q.start,q.end]))
        const current=source.m.snapshot().text
        if(!prior||!current.includes(prior)||current.indexOf(prior)!==current.lastIndexOf(prior))
          throw Error('引用位置已变化，请重新选择原文')
      }
    }
  }
  turns=new Map()
  turn(sid,start){
    if(start){
      this.turns.set(sid,{switched:false,messages:[this.messages.get(sid)].filter(Boolean)})
      this.messages.delete(sid)
    }
    else this.turns.delete(sid)
  }
  locks=new Map()
  async target(root,path){
    const file=await this.ctx.fs.resolve(path,{cwd:root})
    return file.targetKey??this.ctx.fs.processPath(file)
  }
  checkTarget(b,key){
    if(this.locks.has(key) && this.locks.get(key)!==b)throw Error('同一文件正在其他会话提交')
    for(const {book} of this.active.values()){
      if(book!==b && book.key===key && (book.pending.size || book.m.snapshot().dirty))throw Error('同一文件还有未同步的输入')
    }
  }
  async waitInput(b,signal){
    if(!b.pending.size || [...b.pending].some(id=>!b.views.has(id)))return
    await new Promise(resolve=>{
      const finish=()=>{
        clearTimeout(timer)
        signal?.removeEventListener('abort',finish)
        b.waiters.delete(finish)
        resolve()
      }
      const timer=setTimeout(finish,5000)
      b.waiters.add(finish)
      signal?.addEventListener('abort',finish,{once:true})
    })
  }
  active=new Map()
  constructor(ctx,table,cacheDir=tmpdir()){this.ctx=ctx;this.table=table;this.cacheDir=cacheDir}
  has(sid){return this.books.has(sid)||!!this.table.get(sid)}
  async scope(sid){
    if(this.closed || typeof sid!=='string'||!sid)throw Error('会话不可用')
    const root=localRoot(await this.ctx.workspaceFiles.scopeOf(sid),sid)
    if(!root)throw Error('工作区不可用')
    return root
  }
  // Release quiet sessions without dropping live input, a turn or an in-flight operation.
  idle(b){
    clearTimeout(b.idle)
    if(this.closed || b.views.size)return
    const timer=b.idle=setTimeout(()=>{
      if(b.idle!==timer)return
      const s=b.m.snapshot()
      if(!s.canUndo && !s.canRedo)this.hibernate(b)
      else this.packing=this.packing.then(()=>this.hibernate(b,timer)).catch(()=>this.idle(b))
    },60000)
    timer.unref?.()
  }
  async hibernate(b,timer=b.idle){
    const s=b.m.snapshot()
    const changed=()=>this.closed || b.idle!==timer || b.views.size || b.pending.size ||
      b.m.snapshot()!==s || s.dirty || s.nativeConflict || s.saveError
    if(changed())return
    const busy=()=>b.operations || this.turns.has(b.sid) || b.waiters.size || this.locks.get(b.key)===b || s.busy
    if(busy()){this.idle(b);return}
    let file,digest
    if(s.canUndo || s.canRedo){
      const data=await packHistory(b.m.historyState())
      digest=hash('sha256',data)
      await mkdir(this.cacheDir,{recursive:true,mode:0o700})
      file=join(this.cacheDir,randomUUID()+'.bin')
      try{await writeFile(file,data,{flag:'wx',mode:0o600})}
      catch(e){if(e.code!=='EEXIST')await discard(file);throw e}
      // A subscriber or edit may have arrived while writing. Publish only a complete, current file.
      if(changed() || busy()){
        if(!changed())this.idle(b)
        await discard(file)
        return
      }
    }
    const resume=b.resume===b.m.epoch()
    if(file || resume)this.cold.set(b.record,{file,digest,resume,path:s.path,version:s.version})
    clearTimeout(b.fallback)
    this.active.delete(b.record)
    this.books.delete(b.record)
  }
  async load(sid,documentId){
    const root=await this.scope(sid)
    const record=this.recordKey(sid,documentId)
    if(!this.books.has(record)){
      const init=this.initialize(sid,root,record,documentId)
      this.books.set(record,init)
      init.catch(()=>this.books.delete(record))
    }
    const b=await this.books.get(record)
    this.idle(b)
    if(b.root!==root)throw Error('工作区已切换')
    return b
  }
  async initialize(sid,root,record,documentId){
    let row=this.table.get(record)
    if(documentId && !row)throw Error('文稿不属于当前会话')
    if(row && row.root!==root)throw Error('原稿工作区已变更')
    if(row?.pending&&row.intentHash&&['initial','rename','duplicate'].includes(row.operation)){
      // Never replay a destructive step after interruption. Rebind only with
      // matching bytes and a confirmed missing source for completed renames.
      const read=path=>document(this.ctx,{sessionId:sid,action:'read',path}).catch(()=>null)
      const destination=await read(row.pending)
      const absent=async path=>{
        const file=await this.ctx.fs.resolve(path,{cwd:root})
        return this.ctx.fs.stat(file).then(()=>false,e=>e.code==='FS_NOT_FOUND')
      }
      if(destination&&hash('sha256',destination.text)===row.intentHash&&
          (row.operation==='initial'||row.operation==='rename'&&await absent(row.path))){
        row={...row,path:row.pending,version:destination.version,fresh:false,revision:randomUUID(),
          previous:row.operation==='rename'?row.path:row.previous,pristine:false,
          operation:undefined,pending:undefined,draft:undefined,intentHash:undefined,intentId:undefined}
        await this.table.put(record,row)
      }else if(!destination&&await absent(row.pending)){
        row={...row,pending:row.operation==='duplicate'&&row.pendingSave?row.path:undefined,operation:undefined}
        await this.table.put(record,row)
      }
    }
    const b={sid,root,record,documentId,operations:0,revision:row?.revision??randomUUID(),generation:randomUUID(),seq:0,
      views:new Map(),waiters:new Set(),pending:new Set(),receipts:new Map(),tail:Promise.resolve(),hidden:!!row?.hidden}
    b.m=createEditor(sid,{crypto,setTimeout,clearTimeout,host:true,request:async data=>{
      if(await this.scope(sid)!==root)throw Error('工作区已切换')
      const write=['create','save'].includes(data.action)
      const key=write && await this.target(root,data.path)
      if(write){
        if(data.action==='save' && b.key && b.key!==key)throw stale()
        this.checkTarget(b,key)
        b.signal?.throwIfAborted()
        if(b.pending.size)throw Error(blocked)
        await this.persist(b,data.path)
        b.signal?.throwIfAborted()
      }
      try{
        if(write)this.checkTarget(b,key)
        const result=await document(this.ctx,{...data,signal:b.signal})
        if(write){
          const disk=await document(this.ctx,{sessionId:sid,action:'read',path:data.path})
          if(disk.version!==result.version||disk.text!==data.text)throw Error('保存结果待核对')
        }
        return result
      }catch(e){
        if(e.code==='FS_STALE_VERSION')throw stale()
        if(e.code==='FS_ALREADY_EXISTS')throw Error('文件已存在或版本已变化，未覆盖。请另选新文件名。')
        throw Error(write?'保存结果待核对，请检查文件、权限和大小（最多 1 MiB）':'无法读取工作区文稿')
      }
    }})
    b.automatic=row?.automatic
    b.pristine=!!row?.pristine
    b.operation=row?.operation
    b.intentHash=row?.intentHash
    b.intentId=row?.intentId
    b.previous=row?.previous
    if(row?.fresh){
      b.unconfirmed=row.pending
      b.review=row.draft!==undefined||!!row.pending
      b.m.set({path:row.path,workspaceId:root,filePath:'draft:'+documentId,fresh:true,text:row.draft??'',
        dirty:row.draft!==undefined,version:'',bom:'',eol:'\n',error:!!row.pending,
        status:row.pending?'首次保存结果待核对 '+row.pending:b.review?'已恢复草稿，尚未保存':'尚未创建文件 · '+row.path})
    }else if(row?.path){
      if(!await b.m.open('read',row.path))throw Error('无法恢复当前稿，请核对磁盘文件')
      const disk=b.m.snapshot()
      b.key=await this.target(root,row.path)
      if(row.version!==disk.version)b.revision=randomUUID()
      const save=row.pendingSave
      if(save&&!row.operation&&row.pending===row.path&&row.draft!==undefined&&
         knownVersion(row.version)&&knownVersion(save.version)&&knownVersion(disk.version)&&
         save.binding===saveBinding(b,row.path,b.key)&&hash('sha256',savedBytes(save,row.draft))===save.digest){
        b.pendingSave=save
        // The editor normalizes BOM and line endings. Verify the actual bytes of this version.
        if(row.version===save.version&&row.revision===save.revision&&disk.version!==save.version&&row.draft===disk.text){
          const actual=await document(this.ctx,{sessionId:sid,action:'read',path:row.path})
          if(actual.version===disk.version&&hash('sha256',actual.text)===save.digest&&
             await this.scope(sid)===root&&await this.target(root,row.path)===b.key){
            const current=this.table.get(record)
            if(current?.revision!==row.revision||current.pending!==row.pending||current.intentId!==row.intentId)throw stale()
            await this.persist(b)
            b.pendingSave=undefined
            row={...row,pending:undefined}
          }
        }
      }
      if(row.draft!==undefined && row.draft!==disk.text){
        b.m.manual(row.draft)
        b.review=true
        const conflict=row.version!==disk.version
        b.m.set({nativeConflict:conflict,error:conflict,status:conflict?'磁盘版本已变化，请核对草稿':'已恢复草稿，尚未保存'})
      }
      if(row.pending){b.unconfirmed=row.pending;b.review=true}
      if(row.pending)b.m.set({status:'保存结果待核对，请检查 '+(row.path===row.pending?row.path:row.path+' 和 '+row.pending),error:true})
    }
    const cold=this.cold.get(record)
    if(cold && cold.path===row?.path && cold.version===b.m.snapshot().version){
      if(cold.file){
        try{
          const data=await readFile(cold.file)
          if(hash('sha256',data)===cold.digest)b.m.restoreHistory(unpackHistory(data))
        }catch{ /* A missing cache must never prevent opening the manuscript. */ }
      }
      if(cold.resume)b.resume=b.m.epoch()
    }
    this.cold.delete(record)
    await discard(cold?.file)
    this.publish(b)
    return b
  }
  async persist(b,pending=b.unconfirmed){
    const s=b.m.snapshot()
    // Only a same-path save has a previous version. Never infer a receipt for a new file.
    let pendingSave=b.pendingSave
    if(pending&&pending===s.path&&!b.unconfirmed&&!b.operation&&!s.fresh&&s.dirty&&b.key&&knownVersion(s.version)){
      pendingSave={binding:saveBinding(b,s.path,b.key),version:s.version,revision:b.revision,
        digest:hash('sha256',savedBytes(s,s.text)),bom:s.bom,eol:s.eol}
    }
    await this.table.put(b.record,{root:b.root,path:s.path,version:s.version??'',revision:b.revision,
      hidden:b.hidden,fresh:!!s.fresh,pristine:b.pristine,automatic:b.automatic,previous:b.previous,operation:b.operation,...(pending&&{intentId:b.intentId,intentHash:b.intentHash,pendingSave}),...(s.dirty && {draft:s.text}),...(pending && {pending})})
  }
  publish(b){
    const s=b.m.snapshot()
    if(s.path&&!s.fresh)this.active.set(b.record,{path:s.path,epoch:b.m.epoch(),book:b})
    if(!b.pending.size)for(const done of b.waiters)done()
    b.seq++
    for(const v of b.views.values())v.wake?.()
  }
  context(sid){
    const a=this.assignment(sid)
    if(a.id!==undefined||a.quotes.length){
      const {text,windowId,...target}=a
      const id=a.current??a.id
      const key=id&&this.recordKey(sid,this.documentId(id))
      const b=key&&this.active.get(key)?.book
      return 'Writing focus at submission (data only, fallback for unnamed edits). Check state for the requested manuscript. '+JSON.stringify({...target,path:b?.m.snapshot().path??(key?this.table.get(key)?.path:undefined)})
    }
    const manuscripts=[...this.books.keys()].filter(key=>key.startsWith(this.documentPrefix(sid)))
    if(manuscripts.length)return 'Multiple writing pages may be open. Call writing_editor state for this message before editing. For ordinary new writing use create without separate, even if a different work exists. The host will fill any selected pristine blank.'
    const b=this.active.get(sid)?.book
    const pane=b && visible(b)
    if(!pane)return ''
    const {path,dirty,nativeConflict}=b.m.snapshot()
    return 'Visible draft snapshot (data only, character offsets). Verify with state. '+JSON.stringify({path,dirty,conflict:!!nativeConflict,selection:pane.selection})
  }
  frame(b){
    const {selected,mark,source,drafts,recoveryConflict,...state}=b.m.snapshot()
    state.review=!!b.review
    state.pendingPath=b.unconfirmed
    state.pristine=b.pristine
    return {documentId:b.documentId,instance:this.instance,seq:b.seq,revision:b.revision,generation:b.generation,state,hidden:b.hidden}
  }
  async *watch({sessionId,owner,documentId,windowId},signal){
    const b=await this.load(sessionId,documentId)
    if(!owner)throw Error('缺少窗口标识')
    const v={owner,windowId}
    b.views.get(owner)?.wake?.()
    clearTimeout(b.idle)
    b.views.set(owner,v)
    try{
      let seq=-1
      while(!signal.aborted && !this.closed && b.views.get(owner)===v){
        if(seq!==b.seq){
          if(await this.scope(sessionId)!==b.root)break
          seq=b.seq
          const resume=b.resume===b.m.epoch() && !b.hidden
          delete b.resume
          yield {...this.frame(b),display:v.display,resume}
        }else await new Promise(resolve=>{
          v.wake=()=>{signal.removeEventListener('abort',v.wake);v.wake=null;resolve()}
          signal.addEventListener('abort',v.wake,{once:true})
        })
      }
    }finally{
      v.finish?.(false)
      if(b.views.get(owner)===v){
        b.views.delete(owner)
        this.idle(b)
        if(b.pending.has(owner))for(const done of b.waiters)done()
        const s=b.m.snapshot()
        if(s.dirty && !(s.fresh&&untitled(s.path)) && !b.review && !s.nativeConflict && !s.saveError && !b.views.size && !b.pending.size){
          const revision=b.revision
          clearTimeout(b.fallback)
          b.fallback=setTimeout(()=>{
            if(!this.closed && !b.views.size && b.revision===revision)
              void this.execute(sessionId,{action:'save',revision,documentId},{client:true}).catch(()=>{})
          },600)
          b.fallback.unref?.()
        }
      }
    }
  }
  async request(a){
    const {sessionId:sid,action,owner,revision}=a
    if(action==='submitted'){
      if(!a.rpcId||typeof a.rpcId!=='string')throw Error('缺少消息标识')
      const key=JSON.stringify([sid,a.rpcId])
      if(!this.submissions.has(key)){
        const id=a.targetId||null
        if(id)this.recordKey(sid,this.documentId(id))
        this.submissions.set(key,{id,pristine:!!a.pristine,revision:a.sentRevision,windowId:a.windowId})
        this.admissions.get(key)?.release()
        if(this.submissions.size>256)this.submissions.delete(this.submissions.keys().next().value)
      }
      return {}
    }
    if(action==='catalog')return document(this.ctx,{sessionId:sid,action})
    if(action==='newDraft'||action==='rescue'){
      const key=JSON.stringify([action,sid,owner,a.id])
      if(a.id&&this.toolCalls.has(key))return this.toolCalls.get(key)
      const created=this.allocate(async()=>{
        if(action==='newDraft')return this.blank(sid,a)
        const b=await this.load(sid,a.documentId)
        const s=b.m.snapshot()
        if(!s.path||typeof a.text!=='string'||s.path!==a.path)throw Error('请重新选择暂存')
        const path=await this.available(b.root,s.path.replace(/(\.[^.]+)$/,copySuffix(a.locale,true)+'-'+Date.now()+'$1'),true)
        await this.createVerified({sid,root:b.root},path,s.bom+a.text.replace(/\n/g,s.eol))
        const copy=await this.openDocument(sid,path)
        return {documentId:copy.documentId,path}
      })
      if(a.id)this.toolCalls.set(key,created)
      if(this.toolCalls.size>128)this.toolCalls.delete(this.toolCalls.keys().next().value)
      return created
    }
    if(action==='directory'){
      const root=await this.scope(sid),prefix=this.documentPrefix(sid)
      const documents=[]
      for(const record of this.table.keys()){
        if(record!==sid&&!record.startsWith(prefix))continue
        const row=this.table.get(record)
        if(row.root!==root||!row.path)continue
        documents.push({id:record===sid?'legacy':record.slice(prefix.length),path:row.path,
          fresh:!!row.fresh,hidden:row.hidden,dirty:row.draft!==undefined,pending:row.pending,...(row.fresh&&row.draft&&{preview:row.draft.slice(0,80)})})
      }
      return {documents}
    }
    if(action==='openDocument')return this.openDocument(sid,a.path)
    const b=await this.load(sid,a.documentId),v=b.views.get(owner)
    if(action==='quotation'){
      const text=b.m.snapshot().text
      if(revision!==b.revision||!Number.isSafeInteger(a.start)||!Number.isSafeInteger(a.end)||a.start<0||a.end<=a.start||a.end>text.length)throw stale()
      const quotes=b.quotations??=new Map()
      quotes.set(JSON.stringify([revision,a.start,a.end]),text.slice(a.start,a.end))
      while(quotes.size>24)quotes.delete(quotes.keys().next().value)
      return {}
    }
    if(action==='disk' && a.path===b.m.snapshot().path)return document(this.ctx,{sessionId:sid,action:'read',path:a.path})
    if(action==='list')return document(this.ctx,{sessionId:sid,action})
    if(action==='view'){
      if(v && revision===b.revision){
        const r=a.selection
        v.selection=Array.isArray(r)&&r.length===2&&r.every(Number.isSafeInteger)&&r[0]>=0&&r[0]<r[1]&&r[1]<=b.m.snapshot().text.length?r:undefined
        Object.assign(v,{visible:a.visible===true,revision,mode:a.mode})
        if(v.visible&&b.hidden){b.hidden=false;await serial(b,()=>this.persist(b))}
      }
      return {}
    }
    if(action==='display'){
      if(v?.display && v.display.id===a.id){
        if(v.display.action==='close'&&a.ok===true)v.visible=false
        v.finish(revision===b.revision && a.ok===true)
      }
      return {}
    }
    if(action==='pending'){
      if(revision!==b.revision)throw stale()
      if(a.value)b.pending.add(owner)
      else {b.pending.delete(owner);if(!b.pending.size)for(const done of b.waiters)done()}
      return {}
    }
    if(!['snapshot','edit','save','create','open','copy','undo','redo','hide','resolve','rename','duplicate','acknowledge'].includes(action))throw Error('未知请求')
    return this.execute(sid,a,{client:true,id:a.id})
  }
  async execute(sid,args,options={}){
    const {action,owner}=args
    if(args.documentId!==undefined && ['create','open','copy'].includes(action))throw Error('已绑定的文稿不能替换目标')
    const b=await this.load(sid,args.documentId)
    const id=options.id && JSON.stringify([options.client?owner:'tool',options.id])
    if(id && b.receipts.has(id))return b.receipts.get(id)
    const epoch=b.m.epoch()
    // Composition completion is a separate RPC. Never wait for it inside the queue.
    if(!options.client && !['nativeEnd','state'].includes(action))await this.waitInput(b,options.signal)
    if(id && b.receipts.has(id))return b.receipts.get(id)
    const work=serial(b,async()=>{
      if(this.closed || await this.scope(sid)!==b.root)throw Error('工作区不可用')
      options.signal?.throwIfAborted()
      if(action!=='nativeEnd' && epoch!==b.m.epoch())throw stale()
      b.signal=options.signal
      b.intentId=options.id??args.id??randomUUID()
      let locked=false
      try{
        if(action==='nativeBegin'){
          if(this.locks.has(b.key))throw Error('文件操作尚未结束')
          this.checkTarget(b,b.key)
          this.locks.set(b.key,b)
          locked=true
        }
        const result=await this.perform(b,args,options)
        if(locked && result.success){
          locked=false
          b.nativeId=args.id
          b.release=setTimeout(()=>{if(this.locks.get(b.key)===b)this.locks.delete(b.key)},45000)
          b.release.unref?.()
        }
        return result
      }finally{
        if(locked || (action==='nativeEnd' && b.nativeId===args.id)){
          clearTimeout(b.release)
          this.locks.delete(b.key)
          b.nativeId=null
        }
        b.signal=undefined
      }
    })
    if(id){
      b.receipts.set(id,work)
      const limit=options.client?Math.min(32,Math.max(3,Math.floor(2097152/(b.m.snapshot().text.length||1)))):32
      while(b.receipts.size>limit)b.receipts.delete(b.receipts.keys().next().value)
    }
    return work
  }
  async perform(b,a,{client,tool}){
    const {m}=b,{action,owner}=a,s=m.snapshot()
    const turn=this.turns.get(b.sid)
    if(!b.documentId && !client && turn?.switched && !['nativeEnd','state'].includes(action))throw Error('文稿已关闭或切换，请重新核对目标')
    if(b.unconfirmed&&b.operation&&['save','nativeBegin','compose','undo','redo'].includes(action))throw Error('请先核对 '+s.path+' 和 '+b.unconfirmed)
    if(a.foreign && (s.dirty || b.pending.size))throw Error(blocked)
    if(client && a.path && ['copy','create','open'].includes(action) && typeof a.path!=='string')throw Error('文稿路径无效')
    if(action==='snapshot'){
      if(!s.nativeConflict&&!b.unconfirmed)await m.refresh()
      if(s.version!==m.snapshot().version){b.revision=randomUUID();await this.persist(b);this.publish(b)}
      return this.frame(b)
    }
    if(client && a.revision!==b.revision)throw stale()
    if(b.review&&s.dirty&&!s.fresh&&['nativeBegin','undo','redo','close','open','create'].includes(action))
      throw Error('请先核对恢复稿')
    if(client && ['save','hide'].includes(action) && a.path && s.path!==a.path)throw stale()
    if(action!=='nativeEnd' && action!=='state' && b.pending.size && !(client && ['edit','resolve'].includes(action) && b.pending.has(owner)))throw Error(blocked)
    if(s.busy && action!=='nativeEnd' && action!=='state' && !(action==='edit' && s.nativeInput))throw Error('文稿正在同步')
    const pane=visible(b)
    if(action==='state'){
      const r=await m.run(a)
      const selection=pane?.selection
      const {start,end,target,excerpt,startLine,endLine,length,...info}=r
      if(selection){
        m.select(...selection)
        Object.assign(info,await m.run(a))
      }
      if(b.unconfirmed&&b.unconfirmed===s.path)info.saved=false
      if(s.fresh)Object.assign(info,{saved:false,fresh:true,file_path:undefined})
      if(untitled(s.path)){
        if(s.fresh)Object.assign(info,{needs_name:true,notice:namingPrompt})
        else info.notice='已有文件仍叫“未命名”。请提醒用户点击保存为它改名，不要另建文件。'
      }
      return {...info,pristine:b.pristine,visible:!!pane,mode:pane?.mode,selectionAvailable:!!pane,
        ...(b.pending.size && {saved:false,dirty:true,status:blocked})}
    }
    let result={success:true}
    if(action==='reveal' && !a.query && !a.target && !a.mode && a.paragraph===undefined){
      if(!pane?.selection)return {success:false,error:'当前没有有效选区，请指定段落或原文'}
      m.select(...pane.selection)
    }
    if(action==='acknowledge'){
      if(!b.unconfirmed||a.destination!==b.unconfirmed)throw stale()
      if(!s.fresh){
        const current=await document(this.ctx,{sessionId:b.sid,action:'read',path:s.path})
        if(current.version!==s.version)throw Error('原稿已变化，请先重新核对')
      }
      b.operation=undefined
      b.unconfirmed=undefined
      b.review=!!s.dirty
      m.set({error:false,status:s.dirty?'保留原稿，尚未保存':'保留原稿，未删除其他文件'})
    }else if(action==='compose'&&!client){
      if(!b.pristine||s.dirty||s.text||b.hidden||s.nativeConflict||b.unconfirmed||b.pending.size||
          (a.expected && b.revision!==a.expected))throw Error('起稿前文稿已变化，请确认续写还是另写')
      if(typeof a.text!=='string'||Buffer.byteLength(a.text)>1048576||a.text.includes('\0'))throw Error('请核对正文')
      if(!s.fresh){
        const disk=await document(this.ctx,{sessionId:b.sid,action:'read',path:s.path})
        if(disk.version!==s.version||disk.text)throw stale()
      }
      const normalized=a.text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n')
      m.set({text:normalized,dirty:true})
      try{
        if(s.fresh)await this.allocate(()=>this.initial(b,b.automatic?a.path:undefined))
        else if(!await m.save())throw Error(m.snapshot().status)
      }catch(e){
        m.set(s)
        await this.persist(b)
        throw e
      }
      b.pristine=false
      result={...await m.run({action:'state'}),visible:!!pane}
    }else if(action==='edit'){
      if(!s.path||typeof a.text!=='string'||Buffer.byteLength(a.text)>1048576||a.text.includes('\0'))throw Error('请核对正文，最多 1 MiB')
      this.checkTarget(b,b.key)
      m.manual(a.text)
      if(s.fresh&&untitled(s.path))m.set({status:'草稿已暂存'})
      b.pristine=false
      b.review=a.review===true
      b.pending.delete(owner)
    }else if(action==='resolve'){
      if(typeof a.text!=='string'||Buffer.byteLength(a.text)>1048576||a.text.includes('\0'))throw Error('草稿无效')
      const disk=await document(this.ctx,{sessionId:b.sid,action:'read',path:s.path})
      if(a.version!==disk.version)throw stale()
      m.set({dirty:false,nativeConflict:false,version:undefined})
      if(!await m.refresh()||m.snapshot().version!==a.version){
        m.set({...s,nativeConflict:true,error:true,canUndo:false,canRedo:false})
        throw stale()
      }
      m.set({saveError:null,error:false})
      if(!a.discard)m.manual(a.text)
      b.review=!a.discard
      b.pending.delete(owner)
    }else if(action==='rename'||action==='duplicate'){
      try{Object.assign(result,await this.allocate(()=>this.fileAction(b,a,client)))}
      catch(e){
        if(s.version!==m.snapshot().version)b.revision=randomUUID()
        if(b.unconfirmed)m.set({error:true,status:e.message})
        await this.persist(b)
        this.publish(b)
        throw e
      }
    }else if(s.fresh&&untitled(s.path)&&(action==='hide'||action==='close')){
      b.hidden=![...b.views.values()].some(v=>v.owner!==owner&&v.visible)
      result={success:true,saved:false,draft:s.dirty,path:s.path}
    }else if(action==='save'&&a.name!==undefined){
      if(!s.fresh||!untitled(s.path)||typeof a.name!=='string'||a.expected&&b.revision!==a.expected||b.unconfirmed)throw stale()
      const parts=s.path.split('/'),leaf=parts.pop()
      const ext=a.name.trim().match(/\.(md|txt)$/i)?.[0]??leaf.match(/\.(md|txt)$/i)[0]
      const dest=namedPath(parts.join('/'),a.name,ext)
      if(untitled(dest))throw Error(namingPrompt)
      await this.allocate(()=>this.initial(b,dest))
      b.automatic=false
      result={success:true,saved:true,path:dest}
    }else if(s.fresh && (action==='save'||action==='hide'&&s.dirty)){
      await this.allocate(()=>this.initial(b))
    }else if(action==='save'||action==='hide'){
      if(action==='hide')b.hidden=![...b.views.values()].some(v=>v.owner!==owner&&v.visible)
      if(b.review && action==='hide' && s.dirty)throw Error('请先核对恢复稿')
      if(!await m.save())result={success:false,error:m.snapshot().status}
      else if(action==='save' && s.dirty&&!b.operation){b.unconfirmed=undefined;b.pendingSave=undefined}
    }else if(action==='close'){
      result=await m.run(a,undefined,m.epoch(),()=>{})
      if(result.success)b.hidden=true
    }else{
      result=await m.run(a)
      if(result.success && ['open','create','copy','reveal'].includes(action)){
        if(client || b.views.size)b.hidden=false
        if(tool && !b.views.size && !b.hidden && action!=='reveal')b.resume=b.m.epoch()
      }
    }
    const next=m.snapshot()
    if(!next.dirty&&!b.unconfirmed)b.review=false
    if(s.path!==next.path||s.version!==next.version||s.text!==next.text||action==='resolve')b.revision=randomUUID()
    if(!b.documentId && turn && client && action!=='rename' && (s.path!==next.path || action==='hide'))turn.switched=true
    if(s.path!==next.path && action!=='rename' && !s.fresh){
      b.generation=randomUUID()
      b.key=await this.target(b.root,next.path)
    }
    try{
      if(action!=='reveal' && (action!=='nativeBegin' || s.dirty))await this.persist(b)
    }catch{
      const error='恢复记录未确认，请核对当前文件，勿重复写入'
      m.set({status:error,error:true})
      if(action==='nativeBegin' && result.success)await m.run({action:'nativeEnd',id:a.id,failed:true})
      if(!client)return {...result,error,success:false}
      throw Error(error)
    }finally{this.publish(b)}
    if(client)return {...this.frame(b),...result,...(['undo','redo'].includes(action)&&{historyMark:next.mark}),...(next.nativeConflict && {code:'FS_STALE_VERSION'})}
    if(tool && result.success && ['create','open','copy','reveal','close'].includes(action)){
      const v=pane??(b.views.size===1?[...b.views.values()][0]:null)
      const ok=v && await this.display(b,v,action,a.mode,next.mark)
      result.visible=!!ok && action!=='close'
      if(!ok && action==='close')result.closed=false
      if(!ok && action!=='close'){
        result.displayFailed=true
        if(action==='reveal')Object.assign(result,{success:false,error:'未确认展示，当前视图不可用'})
      }
    }
    return result
  }
  display(b,v,action,mode,mark,openId){
    return new Promise(resolve=>{
      const timer=setTimeout(()=>v.finish?.(false),2500)
      v.finish=ok=>{clearTimeout(timer);delete v.display;delete v.finish;resolve(ok)}
      v.display={id:randomUUID(),action,mode,mark,openId}
      this.publish(b)
    })
  }
  async dispose(){
    this.closed=true
    await Promise.allSettled(this.opening.values())
    for(const init of this.books.values()){
      const b=await init.catch(()=>null)
      if(!b)continue
      clearTimeout(b.fallback)
      clearTimeout(b.release)
      clearTimeout(b.idle)
      for(const done of b.waiters)done()
      for(const v of b.views.values()){v.finish?.(false);v.wake?.()}
      await b.tail
    }
    await this.packing
    await Promise.all([...this.cold.values()].map(row=>discard(row.file)))
    this.cold.clear()
    this.active.clear()
    this.books.clear()
    this.turns.clear()
    this.locks.clear()
  }
}
