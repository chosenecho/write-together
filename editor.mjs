// Keep unchanged lines between edits out of both the AI and keyboard histories.
// Offsets refer to the original text, as in CodeMirror changes.
export function changedRanges(old,text,limit=Infinity) {
  if(old===text)return []
  function trim(a,b,offset) {
    let start=0,i=a.length,j=b.length
    while(start<i && start<j && a[start]===b[start])start++
    while(i>start && j>start && a[i-1]===b[j-1]){i--;j--}
    return {from:offset+start,to:offset+i,insert:b.slice(start,j)}
  }
  // Split around unique shared runs. Bound the index and recursion for large
  // rewrites, and leave repeated or ambiguous runs inside a single edit.
  function split(span,depth=0){
    const {from,to,insert:b}=span, a=old.slice(from,to)
    if(depth>=8 || Math.min(a.length,b.length)<4)return [span]
    const width=Math.min(a.length,b.length)>512?6:2
    function positions(value){
      const index=new Map()
      for(let i=0;i<=value.length-width;i++){
        const key=value.slice(i,i+width)
        index.set(key,index.has(key)?-1:i)
      }
      return index
    }
    let left,right,size=0
    if(a.length+b.length>65536){
      // Sample long lines instead of building an index proportional to a book.
      if(depth>=3)return [span]
      for(const fraction of [.5,.25,.75]){
        const i=Math.floor(a.length*fraction), key=a.slice(i,i+16)
        if(key.length<16 || a.indexOf(key)!==i || a.lastIndexOf(key)!==i)continue
        const j=b.indexOf(key)
        if(j<0 || b.lastIndexOf(key)!==j)continue
        left=i;right=j;size=key.length
        while(left+size<a.length && right+size<b.length && a[left+size]===b[right+size])size++
        break
      }
    } else {
      const first=positions(a),second=positions(b)
      for(let i=0;i<=a.length-width;i++){
        const key=a.slice(i,i+width), j=second.get(key)
        if(first.get(key)!==i || !(j>=0))continue
        let n=width
        while(i+n<a.length && j+n<b.length && a[i+n]===b[j+n])n++
        if(n>size){left=i;right=j;size=n}
        i+=n-1
      }
    }
    if(!size)return [span]
    while(left>0 && right>0 && a[left-1]===b[right-1]){left--;right--;size++}
    const head=trim(a.slice(0,left),b.slice(0,right),from)
    const tail=trim(a.slice(left+size),b.slice(right+size),from+left+size)
    return [head,tail].filter(r=>r.to>r.from || r.insert).flatMap(r=>split(r,depth+1))
  }
  const span=trim(old,text,0)
  if(!span.insert.includes('\n'))return split(span)
  const before=old.slice(span.from,span.to).split('\n'),after=span.insert.split('\n')
  if(before.length!==after.length)return split(span)
  const ranges=[]
  let offset=span.from
  for(let i=0;i<before.length;i++) {
    if(before[i]!==after[i])ranges.push(...split(trim(before[i],after[i],offset)))
    // Extremely fragmented rewrites use one verified span. A later overlapping
    // manual edit invalidates the step instead of risking a partial undo.
    if(ranges.length>limit)return [span]
    offset+=before[i].length+1
  }
  return ranges
}

// A single host write can touch many lines. Verify its spans in order and
// rebuild the document once, even when the user rewrites an entire manuscript.
function replayWrite(text,edits,undo) {
  const parts=[]
  let offset=0,shift=0
  for(const h of edits) {
    const start=h.start+shift
    const before=undo?h.after:h.before,after=undo?h.before:h.after
    if(start<offset || start>text.length || !text.startsWith(before,start))return
    parts.push(text.slice(offset,start),after)
    offset=start+before.length
    if(undo)shift+=h.after.length-h.before.length
  }
  parts.push(text.slice(offset))
  return parts.join('')
}

// Between separate edits only trust a unique unchanged line or block of lines.
export function mapSelection(old,text,start,end) {
  let left=0,right=old.length,next=text.length
  while(left<right && left<next && old[left]===text[left])left++
  while(right>left && next>left && old[right-1]===text[next-1]){right--;next--}
  if(end<=left)return {start,end}
  if(start>=right)return {start:start+next-right,end:end+next-right}
  let shift=0
  for(const change of changedRanges(old,text)){
    if(end<=change.from)return {start:start+shift,end:end+shift}
    if(start<change.to)break
    shift+=change.insert.length-(change.to-change.from)
  }
  const a=old.lastIndexOf('\n',start-1),b=old.indexOf('\n',end)
  if(a<0 || b<0)return
  const block=old.slice(a,b+1),pos=text.indexOf(block)
  if(pos>=0 && old.lastIndexOf(block)===a && old.indexOf(block)===a && text.lastIndexOf(block)===pos)
    return {start:start+pos-a,end:end+pos-a}
}

export function copySuffix(locale='zh',recovered=false){
  const suffix=recovered
    ? {zh:'-恢复',en:'-recovered',ja:'-復元',es:'-recuperado',fr:'-restauré',de:'-wiederhergestellt',ru:'-восстановлено',pt:'-recuperado'}
    : {zh:'-副本',en:'-copy',ja:'-コピー',es:'-copia',fr:'-copie',de:'-Kopie',ru:'-копия',pt:'-cópia'}
  return Object.hasOwn(suffix,locale)?suffix[locale]:suffix.en
}

export function untitled(path){
  return /(?:^|[\\/])(?:未命名|Untitled)(?: \(\d+\))?(?:\.(?:md|txt))?$/i.test(path?.trim()??'')
}

export function createEditor(sessionId, env=globalThis) {
  const {crypto,setTimeout,clearTimeout}=env
  const listeners=new Set()
  let state={path:'',text:'',status:'',dirty:false,workspaceId:'',historyGeneration:0}, timer, saving, stashTimer
  const stashKey=(workspace,path)=>'dsh-writing:v2:draft:'+encodeURIComponent(workspace)+':'+encodeURIComponent(path)
  // Each live editor owns one key per file, including duplicated tabs.
  const owner=crypto.randomUUID()
  // sessionStorage survives reloads but is independent across browser windows.
  // Keep a separate writer UUID even for duplicated tabs.
  let windowId=owner
  try {
    const key='dsh-writing:v2:window'
    windowId=env.sessionStorage.getItem(key)||owner
    env.sessionStorage.setItem(key,windowId)
  } catch { /* storage failures are reported by flushStash */ }
  let activeDraft, mirroredDraft=false
  function readStashes(workspace,path){
    if(env.host)return []
    const base=stashKey(workspace,path), keys=[], drafts=[]
    try {
      for(let i=0;i<env.localStorage.length;i++) {
        const key=env.localStorage.key(i)
        if(key?.startsWith(base+':'))keys.push(key)
      }
      for(const key of keys) {
        const raw=env.localStorage.getItem(key)
        if(raw===null)continue
        try {
          const draft=JSON.parse(raw)
          if(draft?.schema!==2||typeof draft.windowId!=='string'||typeof draft.sessionId!=='string'||typeof draft.text!=='string'||typeof draft.version!=='string')throw Error('invalid draft')
          drafts.push({...draft,key,raw})
        } catch {set({stashUnavailable:true})}
      }
    } catch {set({stashUnavailable:true})}
    return drafts.sort((a,b)=>b.updatedAt-a.updatedAt)
  }
  function clearStash(draft){
    if(!draft)return true
    try {
      if(env.localStorage.getItem(draft.key)===draft.raw)env.localStorage.removeItem(draft.key)
      return true
    } catch {set({stashUnavailable:true});return false}
  }
  function flushStash(){
    if(env.host || mirroredDraft)return
    clearTimeout(stashTimer)
    const {dirty,path,workspaceId,version,text}=state
    if(!dirty || !workspaceId || !version)return
    try {
      const key=stashKey(workspaceId,state.filePath||path)+':'+owner
      const raw=JSON.stringify({schema:2,sessionId,windowId,version,text,updatedAt:Date.now()})
      env.localStorage.setItem(key,raw)
      const previous=activeDraft
      activeDraft={key,raw}
      if(previous && previous.key!==key)clearStash(previous)
      else if(state.stashUnavailable)set({stashUnavailable:false})
    } catch {set({stashUnavailable:true})}
  }
  function recovery(drafts){
    return {drafts,recoveryConflict:drafts[0]??null}
  }
  let flashTimer
  function set(change) {
    if('text' in change)change.quoteError=null
    if(Object.hasOwn(change,'mark'))clearTimeout(flashTimer)
    if(change.status==='未保存' && state.saveError)change={...change,status:state.saveError,error:true}
    if(Object.hasOwn(change,'status')&&!Object.hasOwn(change,'error'))change.error=false
    state={...state,...change}
    if(!state.dirty)mirroredDraft=false
    listeners.forEach(fn=>fn())
    if('text' in change || !state.dirty){
      clearTimeout(stashTimer)
      if(state.dirty)stashTimer=setTimeout(flushStash,120)
    }
  }
  async function call(action,data={}) {
    const result=await env.request({sessionId,action,owner,current:state.path,epoch,...data}).catch(e=>{
      if(e.name==='TypeError'||e.name==='TimeoutError')throw Error('连接失败，请检查文稿保存状态')
      throw e
    })
    if(result.error) throw Object.assign(Error(result.error),{code:result.code})
    return result
  }
  async function save() {
    clearTimeout(timer)
    if(state.nativeConflict||state.fresh&&untitled(state.path))return false
    if(saving) return (await saving) && save()
    if(!state.dirty) return true
    if(state.composing || state.busy) return false
    const {text,path,version,eol,bom}=state
    // Closing a tab invalidates queued commands, but its pending save
    // still belongs to the same file until a different version is loaded.
    const stillCurrent=()=>state.path===path && state.version===version
    flushStash()
    set({status:'保存中…',saving:true})
    saving=call('save',{text:bom+text.replace(/\n/g,eol),path,version}).then(result=>{
      if(!stillCurrent())return true
      const dirty=state.text!==text
      set({dirty,review:dirty&&state.review,...result.binding,version:result.version,saveError:null,status:dirty?'未保存':'已保存'})
      if(!dirty){clearStash(activeDraft);activeDraft=null}
      else flushStash()
      return true
    }).catch(e=>{
      if(!stillCurrent())return false
      if(e.code==='FS_STALE_VERSION'){
        clearTimeout(timer)
        flushStash()
        invalidate()
        set({nativeConflict:true,canUndo:false,canRedo:false,selected:false,mark:null})
      }
      set({status:e.message,saveError:e.message,error:true})
      return false
    }).finally(()=>{saving=null;set({saving:false})})
    return saving
  }
  let focus, history=[], cursor=0, view, epoch=0, native, blockedTurn
  const targets=new Map()
  const token=()=>crypto.randomUUID()
  function invalidate() {
    targets.clear()
    focus=null
    history=[]
    cursor=0
    blockedTurn=undefined
    state={...state,historyGeneration:state.historyGeneration+1,historyNotice:''}
  }
  function record(turnId,old,text) {
    history.length=cursor
    if(turnId===blockedTurn)return
    if(history.at(-1)?.turnId!==turnId)history.push({turnId,writes:[]})
    const edits=changedRanges(old,text,2048).map(({from,to,insert})=>({
      start:from,before:old.slice(from,to),after:insert
    }))
    history.at(-1).writes.push(edits)
    if(history.length>20)history.shift()
    cursor=history.length
    return edits[0]
  }
  function discardThrough(index) {
    // A later write in this same turn must not resurrect a partial undo.
    blockedTurn=history[index].turnId
    history.splice(0,index+1)
    cursor-=index+1
  }
  function paragraphs() {
    return [...state.text.matchAll(/[^\n]+/gu)].filter(m=>m[0].trim())
  }
  function range(start,end) {
    const r={start,end,target:token()}
    targets.set(r.target,r)
    if(targets.size>64) targets.delete(targets.keys().next().value)
    return r
  }
  const splitsPair=i=>state.text.charCodeAt(i)>=0xdc00 && state.text.charCodeAt(i)<=0xdfff &&
    state.text.charCodeAt(i-1)>=0xd800 && state.text.charCodeAt(i-1)<=0xdbff
  const safeEnd=i=>splitsPair(i)?i-1:i
  function describe(r) {
    if(!r) return {}
    const line=i=>state.text.slice(0,i).split('\n').length
    return {start:r.start,end:r.end,startLine:line(r.start),endLine:line(Math.max(r.start,r.end-1)),target:r.target,excerpt:state.text.slice(r.start,safeEnd(Math.min(r.end,r.start+360))),length:r.end-r.start}
  }
  function locate({query,occurrence,paragraph,target}) {
    if(target) {
      if(targets.has(target)) return targets.get(target)
      throw Error('目标已过期，请重新定位')
    }
    if(paragraph!==undefined) {
      const list=paragraphs(), item=list[paragraph===-1?list.length-1:paragraph-1]
      if(!item) throw Error('没有该段落')
      return range(item.index,item.index+item[0].length)
    }
    if(query) {
      let i=-1, n=0
      while((i=state.text.indexOf(query,i<0?0:i+query.length))!==-1) {
        n++
        if(occurrence===n) return range(i,i+query.length)
        if(!occurrence && n===1 && state.text.indexOf(query,i+query.length)===-1) return range(i,i+query.length)
      }
      if(n>1 && !occurrence) throw Error('共匹配 '+n+' 处，请明确 occurrence 后定位')
      throw Error('未找到对应文字')
    }
    if(focus) return focus
    throw Error('请先定位文稿中的目标')
  }
  function select(start,end) {
    if(state.busy && !state.nativeInput)return
    if(start===end || !state.text.slice(start,end).trim()){
      if(state.selected){
        if(focus?.start===state.selected.start && focus.end===state.selected.end)focus=null
        set({selected:false})
      }
      return
    }
    if(state.selected && focus?.start===start && focus.end===end) return
    focus=range(start,end)
    set({mark:null,selected:{start,end}})
  }
  function manual(text) {
    if(text===state.text) return
    mirroredDraft=false
    // Keep only operations whose location survives a non-overlapping manual change.
    const old=state.text
    let a=0,b=old.length,c=text.length
    while(a<b && a<c && old[a]===text[a]) a++
    while(b>a && c>a && old[b-1]===text[c-1]) {b--;c--}
    // Map outstanding targets through the changed interval [a,b) -> [a,c).
    for(const r of targets.values()) {
      if(r.start===r.end && r.start===a && b===a) r.end=c
      else if(b<=r.start){r.start+=c-b;r.end+=c-b}
      else if(a<r.end){
        // A local request cannot acquire text from outside its original span.
        if(a<r.start || b>r.end || (a===r.start && b===r.end && c===a)) {
          targets.delete(r.target)
          if(focus===r) focus=null
        } else r.end+=c-b
      }
    }
    const inserted=text.slice(a,c)
    history.length=cursor
    // Project the hand edit back through each AI write, newest first.
    for(let i=cursor-1;i>=0;i--) {
      const writes=history[i].writes
      for(let j=writes.length-1;j>=0;j--)for(const h of writes[j]) {
        if(b<=h.start && (a<h.start || h.after.length)) h.start+=inserted.length-(b-a)
        else if(a>=h.start+h.after.length && a>h.start) {
          a+=h.before.length-h.after.length
          b+=h.before.length-h.after.length
        } else {
          // An insertion exactly at a deletion anchor is ambiguous.
          const r=a>h.start && b<h.start+h.after.length && mapSelection(h.after,h.before,a-h.start,b-h.start)
          if(!r) {
            discardThrough(i)
            return change(text,null,'手改与 AI 修改重叠，该轮及更早的修改已无法撤销。')
          }
          h.after=h.after.slice(0,a-h.start)+inserted+h.after.slice(b-h.start)
          h.before=h.before.slice(0,r.start)+inserted+h.before.slice(r.end)
          a=h.start+r.start
          b=h.start+r.end
        }
      }
    }
    change(text,null)
  }
  function change(text,mark,historyNotice=state.historyNotice) {
    if(mark){
      targets.clear()
      targets.set(mark.target,mark)
      focus=mark
    }
    set({text,review:!!state.review && !state.fresh,mark,historyNotice,selected:false,dirty:true,status:'未保存',canUndo:cursor>0,canRedo:cursor<history.length})
    clearTimeout(timer)
    if(!env.host && !state.review && !state.nativeConflict && !(state.fresh&&untitled(state.path)))timer=setTimeout(save,600)
  }
  async function applyHistory(action) {
    const undo=action==='undo'
    const step=history[undo?cursor-1:cursor]
    if(!step) throw Error((undo && state.historyNotice)||'没有可安全恢复的修改')
    if(state.nativeConflict)throw Error(state.status)
    let text=state.text
    const writes=undo?step.writes.toReversed():step.writes
    for(const edits of writes) {
      text=replayWrite(text,edits,undo)
      if(text===undefined) {
        if(undo)discardThrough(cursor-1)
        else history.length=cursor
        const historyNotice='原文已变化，无法安全恢复整轮修改。'
        set({historyNotice,canUndo:cursor>0,canRedo:cursor<history.length})
        throw Error(historyNotice)
      }
    }
    // Publish only after the complete turn has passed validation.
    cursor+=undo?-1:1
    view?.beforeSync?.(text)
    const first=writes.at(-1)[0]
    change(text,range(first.start,first.start+(undo?first.before:first.after).length))
    if(!await save()) throw Error(state.status)
  }
  async function open(action,path,initial='',manualIntent=true,receipt) {
    if(!['read','create','copy'].includes(action) || state.busy || state.composing || !path) return false
    const requestedEpoch=epoch
    if(action!=='copy' && !(state.nativeConflict && !state.dirty) && !(await save())) return false
    if(action==='copy' && saving) await saving
    if(requestedEpoch!==epoch || state.busy || state.composing || saving || (state.dirty && action!=='copy')) return false
    if(manualIntent)epoch++
    const openingEpoch=epoch
    // The editor keeps autosaving while the user or AI decides. From
    // execution of copy until completion only the destination may be written.
    clearTimeout(timer)
    flushStash()
    set({busy:true,opening:true,copying:action==='copy',status:'正在打开…'})
    try {
      const source=action==='copy'?state.bom+state.text.replace(/\n/g,state.eol):initial
      const result=await call(action==='read'?'read':'create',{path,text:source,opening:action})
      if(receipt && action!=='read')Object.assign(receipt,{path,file_path:result.filePath??path,saved:true})
      if(openingEpoch!==epoch)throw Error('文稿已关闭或切换，未重新展示。请核对已写入文件。')
      if(!manualIntent)epoch++
      const raw=result.text??source
      set({nativeConflict:false,saveError:null,filePath:result.filePath??path})
      if(action==='copy')clearStash(activeDraft)
      activeDraft=null
      const drafts=action==='read'?readStashes(result.workspaceId,state.filePath):[]
      try { env.sessionStorage.setItem('dsh-writing:v2:path:'+sessionId,path) } catch {}
      invalidate()
      set({path,...recovery([]),workspaceId:result.workspaceId,source:false,text:raw.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n'),bom:raw.startsWith('\uFEFF')?'\uFEFF':'',
        eol:raw.includes('\r\n')?'\r\n':'\n',version:result.version,dirty:false,status:'已保存',error:false,canUndo:false,canRedo:false,mark:null,selected:false})
      const candidates=drafts.filter(d=>d.text!==state.text)
      const stash=candidates[0]
      if(candidates.length===1 && stash.sessionId===sessionId && stash.version===result.version) {
        activeDraft=stash.windowId===windowId?stash:null
        set({text:stash.text,dirty:true,review:true,status:'已恢复草稿，尚未保存',mark:null})
      } else if(stash) {
        set({...recovery(candidates),status:'发现本地暂存，已保留正式文件'})
      }
      return true
    } catch(e) {
      set({status:state.saveError?state.saveError+' · '+e.message:e.message,error:true})
      return false
    } finally {
      set({busy:false,opening:false,copying:false})
      if(!env.host && action==='copy' && state.dirty && openingEpoch===epoch && !state.nativeConflict && !state.saveError)
        timer=setTimeout(save,600)
    }
  }
  // A live conflict owns the current input. Read the disk again only when the
  // user chooses which version to keep. Restore never writes implicitly.
  async function resolveConflict(discard){
    if(state.busy || state.composing || saving || !state.dirty)return false
    const {path}=state, before=epoch, local=state.text
    flushStash()
    set({busy:true})
    try {
      const disk=await call('read',{path})
      if(before!==epoch || local!==state.text)return false
      invalidate()
      const raw=disk.text
      clearTimeout(timer)
      if(discard){
        if(!clearStash(activeDraft))return false
        activeDraft=null
      }
      set({version:disk.version,bom:raw.startsWith('\uFEFF')?'\uFEFF':'',eol:raw.includes('\r\n')?'\r\n':'\n',
        text:discard?raw.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n'):local,dirty:!discard,
        mark:null,selected:false,canUndo:false,canRedo:false,nativeConflict:false,saveError:null,
        status:discard?'已丢弃本地草稿':'已恢复草稿，尚未保存。保存后将覆盖当前文件'})
      if(!discard)flushStash()
      return true
    } catch(e){set({status:e.message,error:true});return false}
    finally {set({busy:false})}
  }
  async function recoverStash(asCopy){
    if(state.nativeConflict && state.dirty){
      if(!asCopy)return resolveConflict(false)
      return open('copy',state.path.replace(/([.][^.]+)$/,'-恢复-'+Date.now()+'$1'))
    }
    const {recoveryConflict:stash,path,drafts}=state
    if(!stash || state.busy || state.composing)return false
    if(state.dirty || saving){set({status:'请先保存当前修改'});return false}
    if(asCopy){
      const copy=path.replace(/([.][^.]+)$/,'-恢复-'+Date.now()+'$1')
      if(!await open('create',copy,stash.text))return false
      return clearStash(stash)
    }
    invalidate()
    mirroredDraft=false
    activeDraft=stash
    set({text:stash.text,dirty:true,review:true,status:'已恢复本地暂存，保存后将覆盖现有文件',...recovery(drafts.filter(d=>d!==stash)),mark:null,selected:false,canUndo:false,canRedo:false})
    flushStash()
    return true
  }
  function discardStash(){
    if(state.nativeConflict && state.dirty)return resolveConflict(true)
    if(state.busy || !state.recoveryConflict || !clearStash(state.recoveryConflict))return
    set({...recovery(state.drafts.filter(d=>d!==state.recoveryConflict)),status:state.dirty?'未保存':'已丢弃本地暂存'})
    flushStash()
  }
  function quote(area,actions) {
    const {selectionStart:start,selectionEnd:end}=area
    const text=area.plain??state.text.slice(start,end)
    const feedback=message=>set(state.error?{quoteError:message}:{status:message})
    if(!text.trim()) return feedback('请先选中文字')
    const quoted=range(start,end)
    // The editor owns the target. Only selected prose goes into chat.
    const segments=new Intl.Segmenter('en',{granularity:'grapheme'})
    let preview='',count=0
    for(const {segment} of segments.segment(text.trim().replace(/\s+/gu,' '))) {
      if(++count>16){preview+='…';break}
      preview+=segment
    }
    const summary={label:preview,title:preview,body:''}
    try {
      if(!actions?.insertQuote(text,summary))return feedback('请切换到普通对话模式再引用')
    } catch {return feedback('引用失败，请检查对话输入框')}
    focus=quoted
    set({selected:false,quoteError:null})
  }
  function ready() {
    if(!state.composing && !state.busy) return Promise.resolve()
    return new Promise((resolve,reject)=>{
      const finish=()=>{
        if(state.composing || state.busy) return
        clearTimeout(timeout)
        listeners.delete(finish)
        resolve()
      }
      const timeout=setTimeout(()=>{
        listeners.delete(finish)
        reject(Error('输入法或文件载入等待超时，请重试'))
      },8000)
      listeners.add(finish)
    })
  }
  async function run(args,show,expected=epoch,hide) {
    const {action,path}=args
    let displaying=false
    const receipt={}
    const check=()=>{if(expected!==epoch) throw Error('文稿已关闭或切换，请核对目标文件')}
    const result=()=>({mode:/\.md$/i.test(state.path)?(state.source?'source':'formatted'):undefined,path:state.path,file_path:state.filePath,characters:Array.from(state.text).length,saved:!!state.path&&!state.dirty,dirty:!!state.dirty,status:state.status,error:!!state.error,conflict:!!state.nativeConflict,
      visible:!!view?.visible(),canUndo:cursor>0,canRedo:cursor<history.length})
    try {
      if(action==='nativeBegin') {
        if(native)throw Error('文稿已有文件操作')
        // Drain newer input after saving, but never repeat a failed save.
        do {
          await ready();check()
          if(path!==state.path || (args.epoch!==undefined && args.epoch!==epoch))throw Error('文稿已切换')
          if(native || state.busy)throw Error('文稿已有文件操作')
          // Wait for the in-flight save directly so a composition that
          // starts during it gets another ready() check before saving.
          const saved=await (saving || save())
          check()
          if(!saved)throw Error(state.status||'未能保存')
          if(native || state.busy || path!==state.path)throw Error('文稿已有文件操作或已切换')
        } while(state.dirty || state.composing)
        native={id:args.id,turnId:args.turnId??args.id,text:state.text,path:state.path,epoch,reading:args.reading || args.foreign}
        native.timeout=setTimeout(()=>{
          native=null
          set({busy:false,nativeInput:false,nativeConflict:true,error:true,status:'文件操作未确认，请核对磁盘和本地手稿'})
        },45000)
        native.timeout.unref?.()
        clearTimeout(timer)
        // Serialize file operations but keep both inputs editable during reads.
        set({busy:true,nativeInput:!!args.reading})
        return {success:true,version:state.version}
      }
      if(action==='nativeEnd') {
        if(!native || native.id!==args.id)throw Error('文件操作身份不符，未同步')
        const operation=native
        if(operation.ending)throw Error('正在同步文件操作')
        operation.ending=true
        clearTimeout(operation.timeout)
        try {
          const stale=args.stale===true && args.failed===true && args.committed===false
          const external=operation.reading || stale
          const result=await call('read',{path:operation.path,version:external?state.version:undefined})
          if(epoch!==operation.epoch || state.path!==operation.path)throw Error('文件操作已执行，文稿已关闭或切换')
          if(result.unchanged)return {success:true}
          const raw=result.text, text=raw.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n')
          const metadata={version:result.version,bom:raw.startsWith('\uFEFF')?'\uFEFF':'',
            eol:raw.includes('\r\n')?'\r\n':'\n'}
          if(state.dirty || state.composing) {
            if(external && text===operation.text && result.version===state.version) {
              flushStash()
              return {success:true}
            }
            throw Error('文件操作期间正文发生变化，已保留本地草稿，请核对磁盘文件')
          }
          if(!external && ((args.failed && !args.committed && text!==state.text) ||
              (args.version && args.version!==result.version)))throw Error('文件已在外部变化，请核对后再操作')
          const previous=state.text
          const selected=state.selected && mapSelection(previous,text,state.selected.start,state.selected.end)
          if(text!==previous)view?.beforeSync?.(text)
          if(external) {
            invalidate()
            if(selected)focus=range(selected.start,selected.end)
            set({...metadata,text,dirty:false,status:'已同步',mark:null,selected:selected||false,canUndo:false,canRedo:false})
            return {success:true}
          }
          if(text!==previous) {
            const last=record(operation.turnId,previous,text)
            targets.clear()
            focus=selected?range(selected.start,selected.end):last?range(last.start,last.start+last.after.length):null
            set({text,mark:null,selected:selected||false,canUndo:cursor>0,canRedo:false})
          }
          set({...metadata,dirty:false,status:args.failed?'文件操作失败，已核对当前文件':'已同步'})
          clearStash(activeDraft);activeDraft=null
          return {success:true}
        } catch(e) {
          clearTimeout(timer)
          flushStash()
          set({nativeConflict:true,status:e.message,error:true})
          throw e
        } finally {
          native=null;set({busy:false,nativeInput:false})
          if(!env.host && state.dirty && !state.nativeConflict){clearTimeout(timer);timer=setTimeout(save,600)}
        }
      }
      check()
      if(args.occurrence!==undefined && (!Number.isSafeInteger(args.occurrence)||args.occurrence<1))throw Error('出现位置须从 1 开始')
      if(action!=='state'){await ready(); check()}
      if(action==='close') {
        if(path && path!==state.path)throw Error('目标文稿已切换')
        if(!await save() || state.dirty)throw Error(state.status||'未能保存，已保留视图')
        check()
        if(!hide)throw Error('当前宿主无法关闭写作视图')
        await hide()
        try {env.sessionStorage.setItem('dsh-writing:v2:hidden:'+sessionId,'1')} catch {}
        set({status:'已保存'})
        return {...result(),success:true,closed:true}
      }
      if(args.reopenOnly && (action!=='open'||path!==state.path))throw Error('当前稿已切换，不能重试展示')
      if(action==='open' || action==='create' || action==='copy') {
        if(!path || (action==='create' ? typeof args.text!=='string' : args.text!==undefined && action!=='copy')) throw Error('请核对路径和正文')
        if(action==='open' && path===state.path) {if(!state.dirty && !saving && await refresh()===false) throw Error(state.status)}
        else {
          if(!await open(action==='open'?'read':action==='copy'?'copy':'create',path,args.text,false,receipt)) throw Error(state.status)
          expected++
        }
      } else {
        if(path && path!==state.path) throw Error('请先打开目标文件')
        if(action==='state') return {...result(),success:true,paragraphs:paragraphs().length,visibleParagraphs:view?.paragraphs(),...describe(focus)}
        if(!state.path) throw Error('未打开文稿')
        if(action==='reveal') {
          if(args.mode!==undefined && (!/\.md$/i.test(state.path)||!['source','formatted'].includes(args.mode)))throw Error('此文稿不支持该显示模式')
          if(!args.mode || args.query || args.target || args.paragraph!==undefined || state.selected)focus=locate(args)
          else focus=null
          set({mark:focus,...(args.mode && {source:args.mode==='source'})})
        } else if(action==='undo'||action==='redo') await applyHistory(action)
        else throw Error('未知操作')
      }
      check()
      if(show) {
        displaying=true
        try {env.sessionStorage.removeItem('dsh-writing:v2:hidden:'+sessionId)} catch {}
        await show()
        for(let i=0;i<100;i++) {
          check()
          if(view?.visible() && view.reveal(state))break
          if(i===99)throw Error('未确认展示，请用 open 查看原文件，勿重复写入')
          await new Promise(resolve=>setTimeout(resolve,40))
        }
      }
      return {...result(),success:true,...describe(focus)}
    } catch(e) {return {...result(),...(expected!==epoch && receipt.saved && {...receipt,visible:false}),success:false,error:e.message,...(displaying && expected===epoch && {displayFailed:true})}}
    finally {
      if(expected===epoch && state.mark && ['reveal','undo','redo'].includes(action)){
        const mark=state.mark
        clearTimeout(flashTimer)
        flashTimer=setTimeout(()=>{if(state.mark===mark)set({mark:null})},1800)
        flashTimer.unref?.()
      }
    }
  }
  async function refresh() {
    const previous=state
    if(previous.fresh || previous.busy || previous.dirty || previous.composing || saving || !previous.path) return
    try {
      const result=await call('read',{path:previous.path})
      if(state!==previous || (result.version===previous.version && !previous.nativeConflict)) return
      set({nativeConflict:false})
      invalidate()
      set({text:result.text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n'),version:result.version,
        bom:result.text.startsWith('\uFEFF')?'\uFEFF':'',eol:result.text.includes('\r\n')?'\r\n':'\n',
        status:'已同步',canUndo:false,canRedo:false,mark:null,selected:false})
    } catch {if(state===previous)set({status:'未能同步，已保留当前内容',error:true});return false}
    return true
  }
  async function restore() {
    if(state.path || state.busy) return
    let path
    try {if(env.sessionStorage.getItem('dsh-writing:v2:hidden:'+sessionId))return;path=env.sessionStorage.getItem('dsh-writing:v2:path:'+sessionId)} catch {}
    if(!path) {
      try {path=(await call('last')).path}
      catch {if(!state.path&&!state.busy)set({status:'未能读取上次文稿，请手动打开',error:true});return false}
    }
    if(path && !state.path && !state.busy) return open('read',path,'',false)
  }
  async function close(reopen) {
    const closing=++epoch, path=state.path, composing=state.composing
    focus=null
    flushStash()
    set({mark:null,selected:false})
    // The host commits tab removal synchronously. Restore only this close's draft.
    if(composing) {
      clearTimeout(timer)
      await Promise.resolve()
    }
    else await save()
    if(epoch!==closing || state.path!==path) return
    if(composing || state.dirty || state.nativeConflict || state.composing) {
      try {env.sessionStorage.removeItem('dsh-writing:v2:hidden:'+sessionId)} catch {}
      if(composing) set({status:'输入法尚未完成，请核对正文后再关闭',error:true})
      if(reopen) {
        try {await reopen()}
        catch {set({status:'未能重新展开，请打开写作检查草稿',error:true})}
      }
      return
    }
    try {env.sessionStorage.setItem('dsh-writing:v2:hidden:'+sessionId,'1')} catch {}
  }
  function bind(v) {
    // An unmounted input may never receive compositionend. The replacement starts idle.
    if(v && !view && state.composing) set({composing:false})
    view=v
  }
  // Apply authoritative snapshots without consuming another window's local input.
  function receive(next,switching=false) {
    if(switching){
      if(state.dirty && state.text===next.text && !next.dirty)clearStash(activeDraft)
      else flushStash()
      activeDraft=null
      // A Host draft already has a recovery record. Opening it in another
      // window must not create a second, independently recoverable input.
      mirroredDraft=!!next.dirty
      invalidate()
      epoch++
      clearTimeout(timer)
      let drafts=next.path?readStashes(next.workspaceId,next.filePath||next.path):[]
      drafts=drafts.filter((d,i)=>d.text!==next.text && drafts.findIndex(x=>x.text===d.text && x.version===d.version && x.sessionId===d.sessionId)===i)
      const d=drafts[0]
      if(!next.dirty && drafts.length===1 && d.sessionId===sessionId && d.version===next.version){
        activeDraft=d.windowId===windowId?d:null
        next={...next,text:d.text,dirty:true,review:true,status:'已恢复草稿，尚未保存'}
        drafts=[]
      }
      set({nativeConflict:false,saveError:null,...next,...recovery(drafts),selected:false,mark:null,source:false})
    }else{
      if(next.dirty && (!state.dirty || state.text!==next.text))mirroredDraft=true
      if(state.text!==next.text)view?.beforeSync?.(next.text)
      const selected=state.selected && mapSelection(state.text,next.text,state.selected.start,state.selected.end)
      set({...next,selected:selected||false})
    }
    if(!state.dirty){clearStash(activeDraft);activeDraft=null}
  }
  const archive=env.host?{
    historyState:()=>({history,cursor,blockedTurn}),
    restoreHistory(data){
      ;({history,cursor,blockedTurn}=data)
      set({canUndo:cursor>0,canRedo:cursor<history.length})
    }
  }:{}
  return {...archive,pause:()=>clearTimeout(timer),resumeSave:()=>{clearTimeout(timer);timer=setTimeout(save,600)},receive,reveal:()=>!!view?.visible() && view.reveal(state),visible:()=>!!view?.visible(),restore,refresh,recoverStash,discardStash,flushStash,close,call,run,quote,open,save,
    manual,select,set,bind,epoch:()=>epoch,
    history:action=>run({action}),
    snapshot:()=>state,subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn)}}
}
