import {dictionary,statusKeys} from './ui.mjs'
import {connect,replica} from './replica.mjs'
import {createEditor,mapSelection,untitled} from './editor.mjs'
import * as WritingMarkdown from './markdown/editor.mjs'

export function createClient(require, makeEditor=createEditor, window=globalThis.window,remote) {
  const {createElement:h,useLayoutEffect,useEffect,useRef,useState,useSyncExternalStore}=require('react')
  // Older loaders and React-only test hosts expose no UI module.
  let ui
  try { ui=require('@deepseek-ai/dsh-client-ui-primitives/client') } catch {}
  const {Button='button',Input='input',Menu,Modal,Tooltip}=ui??{}
  const primary={className:'kw-primary',...(Button!=='button'&&{variant:'primary'})}
  let locale,translate
  const lang=()=>locale?.getSnapshot().active?.startsWith('zh')||!locale?'zh':'en'
  const t=(key,params={})=>translate?.(key,params)??dictionary[lang()][key].replace(/\{(\w+)\}/g,(_,k)=>params[k])
  const useLanguage=()=>{if(locale)useSyncExternalStore(fn=>locale.subscribe(fn),lang)}
  function message(value){
    if(!value)return ''
    if(/工作区已切换|目录不可用|工作区目录已移除|\(scope\)/.test(value))return t('locationLost')
    if(value.includes('只读工作区'))return t('readOnly')
    const key=statusKeys.get(value)
    if(key)return t(key)
    if(value==='已恢复草稿，尚未保存')return t('restoredDirty')
    if(value==='请先核对恢复稿'||value==='请先核对冲突')return t('checkDraft')
    const available=value.match(/可用名称 (.+)$/)?.[1]
    if(available)return t('duplicate',{name:available})
    if(value.startsWith('已另存为 '))return t('copied',{name:value.slice(5)})
    if(value.startsWith('尚未创建文件'))return t('empty')
    if(/未同步/.test(value))return t('offline')
    if(/待核对|未确认|连接中断/.test(value))return t('unknown')
    if(/安全恢复|历史|还原/.test(value))return t('unsafe')
    if(/文稿名称|具体名称/.test(value))return t('invalid')
    if(/权限|EACCES|denied/i.test(value))return t('denied')
    return !remote?value:t('failed')
  }
  function countText(text){
    const count=Array.from(text.replace(/\s/g,'')).length
    return t(count===1?'character':'characters',{count:count.toLocaleString(lang())})
  }
  function openError(name,error){
    const key=({WRITING_ENCODING:'encoding',WRITING_TOO_LARGE:'large',FS_NOT_FOUND:'missing',ENOENT:'missing'})[error]??'unreadable'
    return t(key,{name})
  }
  function labelMenu(node){node?.closest('[role="menu"]')?.setAttribute('aria-label',t('menu'))}
  let ready,windowId
  const editors=new Map()
  const bookKey=(sid,id)=>id?JSON.stringify([sid,id]):sid
  function editor(sessionId,id) {
    const k=bookKey(sessionId,id)
    if(!editors.has(k)) editors.set(k,remote?replica(sessionId,ready,window,id,windowId):makeEditor(sessionId))
    return editors.get(k)
  }
  const icon=({size=22,className})=>h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.7,strokeLinecap:'round',strokeLinejoin:'round',className,'aria-hidden':true},h('path',{d:'M12 19h7 M16.5 3.5l4 4L9 19l-5 1 1-5z M14.5 5.5l4 4'}))
  const row={display:'flex',alignItems:'center',gap:8,flexWrap:'wrap'}
  // Match Harness message-quotes. Its action component is private to chat slots.
  // Quote insertion and rendering still use the host inputActions.insertQuote API.
  function QuoteAction({anchor,disabled,onClick,copy,m}) {
    return h('div',{ref:anchor,className:'ka-writing-quote',style:{position:'absolute',zIndex:2,visibility:'hidden'}},
      h('button',{type:'button',className:'ka-writing-quote-action',disabled,'aria-label':t('quote'),onPointerDown:e=>e.preventDefault(),onClick},t('quote')),
      h('button',{type:'button',className:'ka-writing-quote-action',disabled,onPointerDown:e=>e.preventDefault(),onClick:async()=>{
        try{const text=copy();if(text?.trim())await window.navigator.clipboard.writeText(text)}
        catch{m.set({quoteError:t('copyError')})}
      }},t('copyText')))
  }
  function Toolbar({m,s,page}) {
    const [panel,setPanel]=useState(null),[path,setPath]=useState(''),[error,setError]=useState('')
    const trigger=useRef(null),field=useRef(null),returnFocus=useRef(null)
    const locked=s.busy||s.composing||page?.busy
    const actions=[{id:'create',label:t('create')},{id:'read',label:t('open')},{id:'copy',label:t('copy')}]
    const menuLabel=t('menu')
    const menuItems=Menu&&actions.map(action=>({...action,label:h('span',{ref:labelMenu},action.label)}))
    const commands=page?[
      ...actions.slice(0,2),{id:'rename',label:t('rename')},
      ...(!s.fresh?[actions[2]]:[])
    ].map(a=>({...a,label:h('span',{ref:labelMenu,title:a.id==='copy'?t(s.dirty?'copyDirty':'copyHint',{name:defaultCopy()}):undefined},a.label)})):menuItems
    function defaultCopy(){return s.path.replace(/(\.[^.]+)$/,lang()==='en'?'-copy$1':'-副本$1')}
    const openPanel=(kind,button)=>{if(page){setPanel(null);void page.act(kind);return}returnFocus.current=button??trigger.current;setError('');setPath(kind==='copy'?defaultCopy():'');setPanel(kind)}
    const closePanel=()=>{setPanel(null);setTimeout(()=>(returnFocus.current??trigger.current)?.focus(),0)}
    useLayoutEffect(()=>{if(!Modal&&panel&&panel!=='menu')field.current?.focus()},[panel])
    useEffect(()=>{
      if(!panel||(panel==='menu'?Menu:Modal))return
      const onKeyDown=e=>{if(e.key==='Escape'&&!e.isComposing){e.preventDefault();closePanel()}}
      window.addEventListener('keydown',onKeyDown)
      return ()=>window.removeEventListener('keydown',onKeyDown)
    },[panel])
    async function submitPanel(){
      const target=path.trim();if(!target){setError(t('pathRequired'));return}
      const ok=await m.open(panel==='copy'?'copy':panel,target)
      if(ok)closePanel();else setError(m.snapshot().status||t('failure'))
    }
    function item(label,icon,onClick,disabled,hint=label,ref,pressed) {
      const control=h(Button,{ref,type:'button',...(Button!=='button'&&{variant:'toolbar'}),
        ...(ref&&{'aria-haspopup':'menu','aria-expanded':panel==='menu'}),
        'aria-pressed':pressed,title:Tooltip?undefined:hint,'aria-label':label,disabled,onClick,
        onMouseDown:e=>e.preventDefault(),
        style:{height:32,display:'inline-flex',gap:6,padding:'0 8px',alignItems:'center',
          cursor:disabled?'default':'pointer',border:0,borderRadius:9,font:'inherit',color:'inherit',
          opacity:disabled?.36:1,background:pressed?'var(--dsw-alias-interactive-bg-hover,#8882)':'transparent'},
        onMouseEnter:e=>{if(!disabled)e.currentTarget.style.background='var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16))'},
        onMouseLeave:e=>{e.currentTarget.style.background=pressed?'var(--dsw-alias-interactive-bg-hover,#8882)':'transparent'}},
        h('svg',{width:16,height:16,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',
          strokeWidth:1.8,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d:icon})),
        h('span',{className:'ka-writing-label'},label))
      return Tooltip?h(Tooltip,{label:hint,side:'bottom',portal:true},control):control
    }
    const more=item(t('more'),'M5 12h.01 M12 12h.01 M19 12h.01',()=>{
      returnFocus.current=trigger.current
      setPanel(panel==='menu'?null:'menu')
    },locked,t('menuHint'),trigger)
    function dialog(){
      if(!panel||panel==='menu')return null
      const title=actions.find(action=>action.id===panel).label
      const label=panel==='copy'?t('copyName'):t('path')
      const content=h('label',null,label,h(Input,{ref:field,'aria-label':label,'data-modal-autofocus':'',value:path,
        onChange:e=>{setPath(e.target.value);setError('')},
        onKeyDown:e=>{if(e.key==='Enter'&&!e.nativeEvent?.isComposing){e.preventDefault();void submitPanel()}}}))
      const alert=error&&h('p',{role:'alert'},error)
      const footer=h('div',{style:{display:'flex',justifyContent:'flex-end',gap:8}},
        h(Button,{type:'button',onClick:closePanel},t('cancel')),
        h(Button,{type:'button',...primary,onClick:()=>void submitPanel()},t('confirm')))
      return Modal?h(Modal,{open:true,title,closeLabel:t('close'),onClose:closePanel,footer},content,alert)
        :h('div',{role:'dialog','aria-label':title,style:{...overlay,zIndex:6,padding:12,minWidth:240}},content,alert,footer)
    }
    const overlay={position:'absolute',right:16,top:48,zIndex:5,padding:6,borderRadius:10,
      background:'var(--dsw-alias-bg-layer-1,Canvas)',boxShadow:'var(--dsw-elevation-panel)',border:'1px solid var(--dsw-alias-border-l1,#8884)'}
    return h('div',{role:'toolbar','aria-label':t('toolbar'),style:{display:'flex',alignItems:'center',
      justifyContent:'space-between',borderBottom:'1px solid var(--dsw-alias-border-l1,#8884)',paddingBottom:7,position:'relative',
      fontSize:13,containerType:'inline-size',containerName:'writingbar'}},
      h('style',null,`
        .ka-writing-label{white-space:nowrap}
        @container writingbar (max-width: 480px){.ka-writing-label{display:none}}
        @container writingbar (max-width: 740px){.ka-writing-label{display:none}}
        .kw-pane [role=group]{background:var(--dsw-alias-interactive-bg-hover);border-radius:9px;padding:2px}
        .kw-pane [role=group] [aria-pressed=true]{background:var(--dsw-alias-bg-layer-1)!important;box-shadow:0 1px 3px #0002}
        .ka-writing-paper::selection{color:inherit;background:var(--dsw-alias-bg-document-selection,Highlight)}
        .ka-writing-quote{
          corner-shape:round;background:var(--dsw-alias-button-floating-fill);
          --dsw-elevation-stroke-color:var(--dsw-alias-border-l3);
          box-shadow:var(--dsw-elevation-panel);border:0;border-radius:999px;
          align-items:center;display:inline-flex;overflow:hidden;
        }
        .ka-writing-quote button{
          color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);
          white-space:nowrap;cursor:pointer;background:transparent;border:0;
          border-radius:0;padding:5px 10px;
        }
        .ka-writing-quote button:focus-visible{background:var(--dsw-alias-button-floating-hover)}
        @media (hover:hover){.ka-writing-quote button:hover:not(:disabled){background:var(--dsw-alias-button-floating-hover)}}
        .ka-writing-quote button:disabled{opacity:.6;cursor:default}
      `),
      h('div',{style:{display:'flex'}},
        item(t('undo'),'M9 5 3 11l6 6 M3 11h12a6 6 0 0 1 6 6v2',()=>m.history('undo'),locked||s.review||s.nativeConflict||!s.canUndo),
        item(t('redo'),'M15 5l6 6-6 6 M21 11H9a6 6 0 0 0-6 6v2',()=>m.history('redo'),locked||s.review||s.nativeConflict||!s.canRedo)),
      // SegmentedControl renders tabs. W02 and reread scenarios require pressed buttons.
      /\.md$/i.test(s.path)&&h('div',{role:'group','aria-label':t('mode'),style:{display:'flex'}},
        item(t('formatted'),'M4 5h16M4 12h16M4 19h10',()=>m.set({source:false}),locked,t('formatHintButton'),undefined,!s.source),
        item(t('source'),'M8 6l-6 6 6 6 M16 6l6 6-6 6 M14 4l-4 16',()=>m.set({source:true}),locked,t('sourceHint'),undefined,!!s.source)),
      h('div',{style:{display:'flex'}},
        page?item(t('open'),'M3 18V5h7l2 3h9v3 M3 19l3-8h16l-3 8z',()=>page.act('read'),locked):item(t('copy'),'M8 8h13v13H8z M16 5V3H3v13h2 M11 14.5h7 M14.5 11v7',
          event=>openPanel('copy',event.currentTarget),locked||s.saving,t('openCopy')),
        item(t('save'),'M5 3h12l4 4v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2 M8 3v6h8V3 M7 21v-8h10v8',()=>page?page.save():m.save(),locked||(!s.dirty&&!s.fresh&&!untitled(s.path))||s.nativeConflict,t('shortcut')),
        Menu?h(Menu,{open:panel==='menu',anchor:more,items:commands,portal:true,align:'end',autoFocus:true,
          onSelect:id=>openPanel(id),onClose:()=>setPanel(null),returnFocus:()=>trigger.current}):more),
      !Menu&&panel==='menu'&&h('div',{role:'menu','aria-label':menuLabel,style:overlay},
        actions.map(({id,label})=>h(Button,{key:id,type:'button',role:'menuitem',onClick:()=>openPanel(id)},label))),
      dialog())
  }
  function MarkdownBody({m,s,inputActions}) {
    const parent=useRef(null),api=useRef(null),tip=useRef(null),frame=useRef(0)
    const labels=()=>({body:t('body'),start:t(s.fresh?'start':'write')})
    useEffect(()=>api.current?.labels(labels()),[lang(),s.fresh])
    function place(){
      cancelAnimationFrame(frame.current)
      frame.current=requestAnimationFrame(()=>{
        const btn=tip.current,el=parent.current
        if(!btn||!el||!api.current) return
        const pos=api.current.position(),box=el.getBoundingClientRect()
        if(!pos||pos.y<box.top||pos.y>box.bottom){btn.style.visibility='hidden';return}
        const x=pos.x-box.left,y=pos.y-box.top,w=btn.offsetWidth,height=btn.offsetHeight
        const above=y-21-height,below=y+21
        btn.style.left=Math.max(4,Math.min(x-w/2,el.clientWidth-w-4))+'px'
        btn.style.top=Math.max(4,Math.min((pos.back?above>=4:below+height>box.height-4)?above:below,box.height-height-4))+'px'
        btn.style.visibility='visible'
      })
    }
    useLayoutEffect(()=>{
      const mounted=WritingMarkdown.mount(parent.current,m,place,labels())
      api.current=mounted
      m.bind(mounted)
      return ()=>{cancelAnimationFrame(frame.current);m.bind(null);api.current=null;mounted.destroy()}
    },[m])
    useLayoutEffect(()=>{api.current.sync(s);place()},[s.text,s.source,s.busy,s.nativeInput,s.mark,s.selected])
    return h('div',{style:{flex:1,minHeight:0,position:'relative'},onScrollCapture:place},
      h('div',{ref:parent,style:{height:'100%'}}),
      s.selected&&h(QuoteAction,{anchor:tip,m,copy:()=>api.current.selectedText(),disabled:s.busy||s.composing,
        onClick:()=>api.current.quote(inputActions)}))
  }
  function DraftList({model,busy,choose}) {
    const [paths,setPaths]=useState(null)
    useEffect(()=>{
      let active=true
      model.call('list').then(result=>{
        if(active) setPaths(result.paths)
      },()=>{if(active) setPaths(false)})
      return ()=>{active=false}
    },[model])
    if(paths===null) return h('p',{role:'status'},t('loading'))
    if(!paths) return h('p',{role:'alert'},t('listError'))
    if(!paths.length) return null
    return h('section',{className:'kw-drafts'},
      h('h3',null,t('library')),
      h('div',null,paths.map(path=>{
        const split=path.lastIndexOf('/')+1
        return h('button',{key:path,type:'button',title:path,disabled:busy,
          onClick:()=>choose?choose(path):void model.open('read',path)},
          h('span',null,path.slice(split)),split>0&&h('small',null,path.slice(0,split)))
      })))
  }

  // Keep the distinguishing part visible even when the full path is clipped.
  function folderLabel(roots, value) {
    const names = pathParts(value)
    for (let i = 1; i <= names.length; i++) {
      const tail = names.slice(-i).join('/')
      if (!roots.some(dir => dir !== value && pathParts(dir).slice(-i).join('/') === tail))
        return tail
    }
    return value
  }
  const pathParts=value=>value?.split(/[\\/]/).filter(Boolean)??[]
  function locationOf(s,roots=[]){
    const parts=pathParts(s.path)
    const name=parts.pop()
    const root=s.workspaceId
    const folder=root?folderLabel(roots,root):''
    return {name,folder:[folder,...parts].filter(Boolean).join(' / '),
      full:s.fresh?root:s.filePath||[root,s.path].filter(Boolean).join('/').replaceAll('\\','/')}
  }
  // Display labels are never used to address a document.
  function FileIdentity({state,roots,label}){
    const {name,folder,full}=locationOf(state,roots)
    return h('div',{'data-writing-file':'',style:{display:'grid',gap:4,minWidth:0,overflowWrap:'anywhere',lineHeight:1.5}},
      label&&h('small',{style:{fontSize:12,color:'var(--dsw-alias-label-secondary)'}},label),
      h('div',{style:{display:'flex',gap:10,alignItems:'center',padding:'10px 12px',borderRadius:10,
        background:'var(--dsw-alias-bg-layer-2, color-mix(in srgb,currentColor 5%,transparent))',border:'1px solid var(--dsw-alias-border-l2)'}},
        h('svg',{width:20,height:22,viewBox:'0 0 20 22','aria-hidden':true,fill:'none',stroke:'currentColor',strokeWidth:1.45,
          strokeLinejoin:'round',strokeLinecap:'round',style:{flexShrink:0,color:'var(--dsw-alias-label-secondary)'}},
          h('path',{d:'M12 2H4a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V7zM12 2v5h5M7 11h6M7 15h4'})),
        h('div',{style:{minWidth:0}},h('strong',{style:{fontSize:15}},name),
          folder&&h('details',{style:{fontSize:13,color:'var(--dsw-alias-label-secondary)'}},
            h('summary',{title:full,'aria-label':t('pathDetails')+' · '+folder,style:{cursor:'pointer'}},folder),
            h('div',{style:{userSelect:'text',marginTop:4}},full)))))
  }
  function changedFile(initial,state){
    return state.workspaceId!==initial.workspaceId||state.filePath!==initial.filePath||
      state.path!==initial.path||state.text!==initial.text||state.version!==initial.version||
      state.recoveryConflict!==initial.recoveryConflict||state.nativeConflict!==initial.nativeConflict||state.review!==initial.review
  }
  function Recovery({page,m,s}){
    const {folder,name,full}=locationOf(s,page.roots)
    const candidate=!s.nativeConflict&&!s.review?s.recoveryConflict:null
    const locked=page.busy||s.busy||s.composing||s.saving
    const button=(label,fn,main=false)=>h(Button,{type:'button',disabled:locked,onClick:fn,...(main?primary:{})},label)
    const copy=()=>page.act(candidate?'rescue':'copy')
    return h('div',{className:'kw-recovery kw-warning','aria-label':t('recovery'),role:'region'},
      h('div',{style:{width:'100%',overflowWrap:'anywhere'},role:'status'},
        h('strong',null,s.nativeConflict?t('conflict'):candidate?t('found'):t('restored')),
        h('div',{title:full},h('b',null,[folder,name].filter(Boolean).join(' / ')),' · ',s.nativeConflict?t('below'):candidate?t('unchanged'):t('replaceNotice'))),
      candidate&&h('select',{'aria-label':t('chooseDraft'),style:{width:'100%',color:'inherit',background:'var(--dsw-alias-bg-layer-1)'},value:candidate.key,
        onChange:e=>m.set({recoveryConflict:s.drafts.find(d=>d.key===e.target.value)})},
        s.drafts.map((d,i)=>h('option',{key:d.key,value:d.key},(i+1)+' · '+new Date(d.updatedAt).toLocaleString(lang())+' · '+(d.text.slice(0,32)||t('blank'))))),
      candidate||s.nativeConflict?button(t('copy'),copy,true):button(t('writeDraft'),page.save,true),
      button(t('compare'),()=>page.options('compare')),
      candidate||s.nativeConflict?button(t('restore'),()=>page.act(candidate?'restoreLocal':'restore')):button(t('copy'),copy),
      button(t('discard'),()=>page.options('discard')))
  }
  function SafetyDialog({page,m,kind}){
    const state=useSyncExternalStore(m.subscribe,m.snapshot)
    const [initial]=useState(()=>state)
    const candidate=!initial.nativeConflict&&!initial.review?initial.recoveryConflict:null
    const [disk,setDisk]=useState(null),[changed,warn]=useState(false),[readIssue,issue]=useState('')
    const compare=kind==='compare',discard=kind==='discard'
    const cancel=()=>{if(!page.busy)page.options(null)}
    const load=()=>m.rpc('disk',{path:initial.path})
    useEffect(()=>{
      let live=true
      load().then(value=>{if(live)setDisk(value)},e=>{if(live){issue(message(e.message)===t('locationLost')?'locationLost':'readError');setDisk(false)}})
      return ()=>{live=false}
    },[])
    const stale=changedFile(initial,state)
    const local=candidate?.text??initial.text
    const external=disk?disk.text.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n'):''
    const column=(label,text,other)=>{
      const lines=text.split('\n'),peer=other.split('\n')
      let start=0,end=0
      while(start<lines.length&&lines[start]===peer[start])start++
      while(end<Math.min(lines.length,peer.length)-start&&lines.at(-end-1)===peer.at(-end-1))end++
      return h('section',{style:{flex:'1 1 290px',minWidth:0}},h('strong',null,label),
        h('div',{tabIndex:0,style:{marginTop:8,whiteSpace:'pre-wrap',overflowWrap:'anywhere',lineHeight:1.7,maxHeight:'42vh',overflow:'auto'}},
          lines.slice(0,start).join('\n'),start>0&&start<lines.length&&'\n',
          start+end<lines.length&&h('mark',{style:{background:'color-mix(in srgb, currentColor 13%, transparent)',color:'inherit'}},lines.slice(start,lines.length-end).join('\n')||'↵'),
          end>0&&'\n',end>0&&lines.slice(-end).join('\n')))
    }
    const run=action=>page.act(action,{diskVersion:disk?.version,initial,candidate,onChanged:value=>{setDisk(value);warn(true)}})
    const blocked=page.busy||stale||changed||(!candidate&&!disk)
    const footer=h('div',{style:{...row,justifyContent:'flex-end'}},
      !initial.fresh&&h(Button,{disabled:blocked&&!(readIssue==='locationLost'&&!page.busy&&!stale&&!changed),onClick:()=>run(candidate?'rescue':'copy')},compare?t('copyMine'):t('copy')),
      h(Button,{'data-modal-autofocus':'',disabled:page.busy,onClick:cancel},compare?t('returnEditor'):t('cancel')),
      !compare&&h(Button,{disabled:blocked,style:{color:'var(--dsw-alias-state-error-primary)'},onClick:()=>run(discard?'discard':'overwrite')},discard?t('discard'):t('overwrite')))
    return h(Modal,{open:true,className:compare?'kw-wide':'',title:compare?t('compare'):discard?t('discardTitle'):t('overwriteTitle'),closeLabel:t('close'),footer,onClose:cancel},
      h('div',{style:{overflowWrap:'anywhere'}},h(FileIdentity,{state:initial,roots:page.roots}),
        candidate&&h('p',null,new Date(candidate.updatedAt).toLocaleString(lang()),' · ',local.slice(0,60)),
        compare?disk&&h('div',{style:{...row,alignItems:'flex-start',marginTop:16}},column(t('mine'),local,external),column(t('file'),external,local)):
          h('p',null,discard?(initial.fresh?t('removeNotice'):t('discardNotice')):t('overwriteNotice')),
        disk===null&&h('p',{role:'status'},t('checkingFile')),
        disk===false&&h('p',{role:'alert'},t(readIssue||'readError')),
        (changed||stale)&&h('p',{role:'alert'},t('changed')),
        page.error&&h('p',{role:'alert'},message(page.error))))
  }
  function saveLabel(s){
    if(s.nativeConflict)return t('paused')
    if(s.error)return message(s.status)
    if(s.saving&&s.status==='保存中…')return t('saving')
    if(s.dirty&&(s.review&&!s.fresh||s.status==='已保存'||s.status==='已同步'))return t('dirty')
    return message(s.status)
  }
  function Body({sessionId,inputActions,m=editor(sessionId),page}) {
    const s=useSyncExternalStore(m.subscribe,m.snapshot)
    const [initialPath,setInitialPath]=useState('')
    const markdown=/\.md$/i.test(s.path)
    const documentKey=JSON.stringify([sessionId,page?.id||s.path,s.historyGeneration])
    const hand=useRef(null)
    // A draft can receive its first path after mount without changing document ID.
    // Reinitialize only on entering plain text, never on an ordinary TXT rename.
    const plain=Boolean(s.path)&&!markdown
    useLayoutEffect(()=>{
      hand.current=plain?WritingMarkdown.plainHistory(s.text):null
    },[documentKey,plain])
    useLayoutEffect(()=>{hand.current?.sync(s.text)},[s.text])
    const pendingSelection=useRef(null),area=useRef(null),mirror=useRef(null),mark=useRef(null)
    const bubble=useRef(null),selectionEdge=useRef(null),release=useRef(null)
    function align(){
      const el=area.current,copy=mirror.current
      if(!el||!copy) return
      copy.style.width=el.clientWidth+'px'
      copy.style.transform='translateY(-'+el.scrollTop+'px)'
      const tip=bubble.current,edge=selectionEdge.current
      if(!tip||!edge) return
      // Follow the active end even for reverse drags or keyboard selections.
      const box=el.getBoundingClientRect(),rect=edge.getBoundingClientRect()
      const back=el.selectionDirection==='backward'
      const point=release.current
      const x=point?point.x:(back?rect.left:rect.right)-box.left
      const y=point?point.y-el.scrollTop:(rect.top+rect.bottom)/2-box.top
      const w=tip.offsetWidth,h=tip.offsetHeight
      const below=y+21,above=y-21-h
      const preferAbove=back?above>=4:below+h>box.height-4
      tip.style.left=Math.max(4,Math.min(x-w/2,el.clientWidth-w-4))+'px'
      tip.style.top=Math.max(4,Math.min(preferAbove?above:below,box.height-h-4))+'px'
      tip.style.visibility=y>=0 && y<=box.height?'visible':'hidden'
    }
    useLayoutEffect(()=>{
      if(markdown) return
      const visible=()=>!!area.current?.getClientRects().length && area.current.clientHeight>0 &&
        area.current.checkVisibility?.({visibilityProperty:true})!==false
      m.bind({visible,beforeSync(text){
        const el=area.current
        if(!el)return
        const range=mapSelection(el.value,text,el.selectionStart,el.selectionEnd)
        pendingSelection.current={el,text,range,direction:el.selectionDirection,top:el.scrollTop}
        release.current=null
      },paragraphs(){
        if(!visible()) return
        // Measure wrapped text only when the model explicitly requests view state.
        const el=area.current, copy=mirror.current
        const page=copy.cloneNode(false)
        page.style.transform='none'
        page.textContent=el.value
        copy.parentNode.append(page)
        try {
          const rect=page.getBoundingClientRect(),range=document.createRange()
          const lines=[...el.value.matchAll(/[^\n]+/gu)].filter(m=>m[0].trim())
          function boundary(bottom) {
            let lo=0,hi=lines.length
            while(lo<hi){
              const mid=(lo+hi)>>1,line=lines[mid]
              range.setStart(page.firstChild,line.index)
              range.setEnd(page.firstChild,line.index+line[0].length)
              const r=range.getBoundingClientRect()
              if((bottom?r.top:r.bottom)-rect.top<el.scrollTop+(bottom?el.clientHeight:0)) lo=mid+1
              else hi=mid
            }
            return lo
          }
          const first=boundary(false)+1,last=boundary(true)
          return first<=last?[first,last]:[]
        } finally {page.remove()}
      },reveal(state){
        const el=area.current
        if(!visible() || el.value!==state.text) return false
        if(!state.mark) return true
        if(!mark.current) return false
        align()
        const top=mark.current.offsetTop
        el.scrollTop=Math.max(0,top-el.clientHeight/3)
        align()
        return top>=el.scrollTop-1 && top<el.scrollTop+el.clientHeight
      }})
      return ()=>m.bind(null)
    },[m,markdown])
    useLayoutEffect(()=>{
      const pending=pendingSelection.current
      pendingSelection.current=null
      if(pending && pending.el===area.current && pending.text===s.text) {
        const {el,range,direction,top}=pending
        if(range)el.setSelectionRange(range.start,range.end,direction)
        el.scrollTop=top
        align()
      }
    },[s.text,documentKey])
    useLayoutEffect(()=>{
      if(!area.current) return
      align()
      const ro=new ResizeObserver(align)
      ro.observe(area.current)
      return ()=>ro.disconnect()
    },[documentKey,s.mark,s.selected])
    useEffect(()=>{void m.restore();return ()=>{if(m.snapshot().dirty&&!m.snapshot().review)void m.save()}},[m])
    const paper={width:'100%',boxSizing:'border-box',border:0,padding:'8px 4px',margin:0,fontFamily:'inherit',
      fontSize:16,lineHeight:'30px',letterSpacing:'normal',whiteSpace:'pre-wrap',overflowWrap:'anywhere',tabSize:4}
    const location=page&&s.path?locationOf(s,page.roots):null
    const savingState=s.nativeConflict||s.error?'error':s.saving?'pending':s.dirty?'dirty':'idle'
    const r=s.mark
    const edge=s.selected && (area.current?.selectionDirection==='backward'?s.selected.start:s.selected.end-1)
    return h('section',{className:'kw-pane','aria-label':t('pane')},
      h('style',null,`
          /* The quote action follows Harness message-quotes, not the pane's rounded buttons. */
          .kw-pane button:not(.dd-swatch):not(.ka-writing-quote-action){font:inherit;border-radius:9px;cursor:pointer;color:inherit;border:0;background:transparent}
          .kw-pane button:not(.dd-swatch):not(.ka-writing-quote-action):enabled:hover{background:var(--dsw-alias-interactive-bg-hover)}
          .kw-pane button:not(.ka-writing-quote-action):disabled{cursor:default;opacity:.5}
          .kw-pane :is(button,input):not(.ka-writing-quote-action):focus-visible{outline:2px solid var(--dsw-alias-label-secondary);outline-offset:-2px}
.kw-pane .kw-start input.kw-path{box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);color:inherit;font:inherit;padding:8px 12px;width:100%;height:40px}
.kw-pane :is(.kw-primary):not(.dd-swatch){background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-inverted);padding:0 16px;min-height:36px;font-weight:500}
.kw-pane :is(.kw-primary):not(.dd-swatch):hover:enabled{background:var(--dsw-alias-button-primary-hover)}
.kw-start>p{color:var(--dsw-alias-label-secondary)}.kw-pane input[aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary)}.kw-pane footer button{border:1px solid var(--dsw-alias-border-l2);min-height:32px;margin:4px}.kw-start{text-align:center;margin:auto;width:min(100%,340px);font-size:14px;line-height:1.55}
.kw-start>svg{display:block;margin:auto;color:var(--dsw-alias-label-secondary);width:34px;height:34px}
.kw-start h2{margin:14px 0 6px;font-size:20px;font-weight:600}

.kw-pane{display:flex;flex-direction:column;height:100%;padding:10px 16px;gap:8px;box-sizing:border-box;overflow:auto;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base)}
.kw-pane{container:writing / inline-size}
.kw-location{display:none;font-size:12px;line-height:1.5;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-secondary)}
@container writing (max-width:480px){.kw-location{display:block}}
.kw-save-state{display:inline-flex;align-items:center;gap:7px;min-width:0;flex:1}
.kw-save-state::before{content:'';width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary,currentColor)}
.kw-save-state[data-state=dirty]::before{background:var(--dsw-alias-state-warning-primary,#b67612)}
.kw-save-state[data-state=pending]::before{background:var(--dsw-alias-accent-primary,#3264db)}
.kw-save-state[data-state=error]::before{background:var(--dsw-alias-state-error-primary,#bd3939)}
.kw-pane footer,.kw-pane [role=toolbar]{flex-shrink:0}
.kw-pane footer{overflow-wrap:anywhere}
.kw-pane [role=dialog],.kw-pane [role=menu]{max-width:100%;box-sizing:border-box}
.kw-pane [role=dialog] input{max-width:100%;box-sizing:border-box}
@container writingbar (max-width: 250px){.kw-pane [role=toolbar] button{padding-inline:4px!important}}.kw-pane footer button{padding:5px 10px}
.kw-start label{display:block;text-align:left;font-size:13px;font-weight:500}
.kw-drafts{text-align:left;margin-bottom:18px}
.kw-drafts h3{margin:0 0 6px;font-size:13px;font-weight:500}
.kw-drafts>div{max-height:180px;overflow:auto}
.kw-drafts button{display:flex;width:100%;min-height:36px;padding:6px 10px;align-items:center;justify-content:space-between;gap:12px}
.kw-drafts :is(span,small){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kw-drafts small{max-width:45%;color:var(--dsw-alias-label-secondary);font-size:12px}
.kw-start .kw-path{box-sizing:border-box;width:100%;margin-top:7px;font-size:14px}.kw-start input::placeholder{color:var(--dsw-alias-label-tertiary)}
.kw-actions{display:flex;gap:10px;margin-top:14px;flex-wrap:wrap}
.kw-pane .kw-actions button{flex:1 1 104px;min-height:38px;border:1px solid var(--dsw-alias-border-l2)}
.kw-recovery{max-height:35%;overflow:auto;align-items:center;display:flex;flex-wrap:wrap;gap:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1);font-size:13px}
.kw-wide[role=dialog]{width:min(880px,94vw)!important;max-width:94vw!important}
.kw-pane .kw-recovery{flex-shrink:0;max-height:42%;line-height:1.55;overflow-wrap:anywhere}
.kw-pane .kw-warning{background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#bf8525) 10%,var(--dsw-alias-bg-base));gap:6px}
.kw-pane .kw-warning button{font-size:13px;min-width:0;white-space:normal;line-height:1.4;height:auto;min-height:32px;padding:5px 8px}
.kw-pane .kw-warning button.kw-primary:enabled{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-inverted)}
.kw-pane .kw-warning button:last-child:enabled{color:var(--dsw-alias-state-error-primary);margin-left:auto}
.kw-pane .kw-warning strong:before{content:'⚠ ';color:var(--dsw-alias-state-warning-primary,currentColor)}
@container writing (max-width:510px){
  .kw-pane .kw-warning{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px}
  .kw-warning>div,.kw-warning>select{grid-column:1/-1}
  .kw-pane .kw-warning button{width:100%}
}
.kw-recovery span{flex:1 1 180px}
.kw-recovery button{border:1px solid var(--dsw-alias-border-l2);padding:4px 9px}
`),
      s.path&&h(Toolbar,{m,s,page}),
      location&&!s.nativeConflict&&!s.review&&!s.recoveryConflict&&h('small',{className:'kw-location',title:location.full},[location.folder,location.name].filter(Boolean).join(' / ')),
      page?.error&&!page.modal&&(!s.error||message(page.error)!==saveLabel(s))&&h('div',{role:'alert'},message(page.error)),
      page&&s.fresh&&s.dirty&&!s.pendingPath&&s.error&&h(Button,{disabled:page.busy,onClick:()=>page.act('rescueCurrent')},t('copyCurrent')),
      page&&s.pendingPath&&(s.fresh||s.pendingRoot||s.path!==s.pendingPath)&&h('div',{role:'alert',className:'kw-recovery'},
        h('span',null,t('checkFiles',{files:[...new Set([s.path,s.pendingRoot?s.pendingRoot+'/'+s.pendingPath:s.pendingPath])].join(' · ')})),
        h(Button,{disabled:page.busy,onClick:()=>page.choose(s.pendingPath,undefined,s.pendingRoot??s.workspaceId)},t('viewTarget')),
        h(Button,{disabled:page.busy,onClick:()=>page.act('acknowledge',{destination:s.pendingPath})},t('keep'))),
      page?s.path&&(s.recoveryConflict||s.nativeConflict||s.review&&!s.fresh&&s.dirty)&&h(Recovery,{page,m,s}):s.path&&(s.recoveryConflict||s.nativeConflict)&&h('div',{
        className:'kw-recovery','aria-label':t('recovery'),role:s.nativeConflict?'alert':'region'},
        h('span',null,s.nativeConflict?s.status:'发现本地草稿，正式文件保持不变。'),
        s.nativeConflict&&s.dirty&&h('button',{type:'button',disabled:s.busy,onClick:()=>void m.recoverStash(false)},t('restore')),
        s.nativeConflict&&s.dirty&&h('button',{type:'button',disabled:s.busy,onClick:()=>void m.discardStash()},t('discardShort')),
        !s.nativeConflict&&s.recoveryConflict&&h('select',{'aria-label':t('chooseDraft'),style:{maxWidth:'100%',color:'inherit',background:'inherit'},
          value:s.recoveryConflict.key,onChange:e=>m.set({recoveryConflict:s.drafts.find(d=>d.key===e.target.value)})},
          s.drafts.map((d,i)=>h('option',{key:d.key,value:d.key},(i+1)+' · '+new Date(d.updatedAt).toLocaleString()+' · '+(Array.from(d.text.slice(0,36)).slice(0,16).join('')||t('blank'))))),
        !s.nativeConflict&&s.recoveryConflict&&h('button',{type:'button',onClick:()=>page?page.act('rescue'):m.recoverStash(true)},t('copyLocal')),
        !s.nativeConflict&&s.recoveryConflict&&h('button',{type:'button',onClick:()=>m.recoverStash(false)},t('restoreLocal')),
        !s.nativeConflict&&s.recoveryConflict&&h('button',{type:'button',onClick:()=>m.discardStash()},t('discardShort')),
        s.nativeConflict&&h('button',{type:'button','aria-label':t('copyCurrent'),onClick:()=>page?page.act('rescueCurrent'):void m.open('copy',s.path.replace(/(\.[^.]+)$/,'-副本$1'))},t('copyCurrent'))),
      markdown?h(MarkdownBody,{key:documentKey,m,s,inputActions}):s.path?h('div',{style:{flex:1,minHeight:0,position:'relative',overflow:'hidden'}},
        h('div',{ref:mirror,'aria-hidden':true,style:{...paper,position:'absolute',pointerEvents:'none',color:'transparent'}},
          r&&s.text.slice(0,r.start),r&&h('mark',{ref:mark,style:{background:'light-dark(rgba(232,175,30,.30),rgba(246,193,64,.24))',color:'transparent',borderRadius:3}},
            s.text.slice(r.start,r.end)||'\u200b'),r&&s.text.slice(r.end),
          s.selected&&s.text.slice(0,edge),
          s.selected&&h('span',{ref:selectionEdge},s.text.slice(edge,edge+1)),
          s.selected&&s.text.slice(edge+1)),
        h('textarea',{key:documentKey,ref:area,className:'ka-writing-paper','aria-label':t('body'),value:s.text,readOnly:!!s.busy&&!s.nativeInput,onScroll:align,
          onChange:e=>{hand.current.input(e.target);m.manual(e.target.value)},
          onPointerDown:()=>{release.current=null},
          onPointerUp:e=>{
            const el=e.currentTarget,rect=el.getBoundingClientRect()
            if(el.selectionStart===el.selectionEnd) return
            release.current={x:e.clientX-rect.left,y:e.clientY-rect.top+el.scrollTop}
            align()
          },
          onBlur:e=>{if(!bubble.current?.contains(e.relatedTarget))m.set({selected:false})},
          onSelect:e=>m.select(e.target.selectionStart,e.target.selectionEnd),
          onCompositionStart:()=>m.set({composing:true}),onCompositionEnd:()=>{m.set({composing:false});void m.save()},
          onKeyDown:e=>{
            release.current=null
            if(e.key==='Escape' && !e.nativeEvent.isComposing && s.selected){e.stopPropagation();m.set({selected:false});return}
            if(e.nativeEvent.isComposing || !(e.ctrlKey||e.metaKey)) return
            if(e.key==='s'){e.preventDefault();void m.save()}
            if(e.key.toLowerCase()==='z'&&!e.altKey){
              e.preventDefault()
              if(s.composing||s.busy&&!s.nativeInput)return
              const step=hand.current.step(e.shiftKey)
              if(!step)return
              const {text,caret}=step,el=e.currentTarget
              pendingSelection.current={el,text,range:{start:caret,end:caret},top:el.scrollTop}
              m.manual(text)
            }
          },
          placeholder:s.fresh?t('start'):t('write'),style:{...paper,position:'relative',height:'100%',resize:'none',
            background:'transparent',color:'inherit',outline:'none'}}),
        s.selected&&h(QuoteAction,{anchor:bubble,m,copy:()=>area.current.value.slice(area.current.selectionStart,area.current.selectionEnd),disabled:s.busy||s.composing,
          onClick:()=>m.quote(area.current,inputActions)})):
        page?h('div',{className:'kw-start'},
          h('p',{role:s.error?'alert':'status'},s.error?message(s.status):t('opening')),
          s.error&&h(Button,{onClick:()=>page.pick(true)},t('chooseAgain'))):
        h('div',{className:'kw-start'},
          h(icon,{size:34}),h('h2',null,t('startWriting')),
          h('p',null,t('ask')),
          h(DraftList,{key:sessionId,model:m,busy:s.busy,choose:page?.choose}),
          h('label',null,t('workspacePath'),h(Input,{className:'kw-path',value:initialPath,onChange:e=>setInitialPath(e.target.value),placeholder:t('sample'),'aria-label':t('path'),'aria-invalid':!!s.error,'aria-describedby':s.error?'kw-error-'+sessionId:undefined})),
          s.error&&h('p',{id:'kw-error-'+sessionId,role:'alert',style:{color:'var(--dsw-alias-state-error-primary)',textAlign:'left',fontSize:13}},s.status),
          h('div',{className:'kw-actions'},
            h(Button,{type:'button',disabled:s.busy||!initialPath.trim(),onClick:()=>page?page.choose(initialPath.trim()):void m.open('read',initialPath.trim())},t('open')),
            h(Button,{type:'button',...primary,disabled:s.busy||!initialPath.trim(),onClick:()=>void m.open('create',initialPath.trim())},t('create')))),
      h('footer',{style:{...row,fontSize:12,color:'var(--dsw-alias-label-secondary,inherit)',justifyContent:'space-between'}},
        h('span',{className:page&&s.path?'kw-save-state':undefined,'data-state':savingState,'aria-label':page&&s.path?t('storageLabel'):undefined,id:s.path?'kw-error-'+sessionId:undefined,role:s.error&&s.path?'alert':'status',style:s.error?{color:'var(--dsw-alias-state-error-primary)'}:undefined},!s.path&&s.error?'':page?saveLabel(s):message(s.status),s.quoteError?' · '+message(s.quoteError):'',s.historyNotice&&!s.error?' · '+message(s.historyNotice):'',s.stashUnavailable?' · '+t('stashError'):'',s.historyAction&&!s.error?' · '+t(s.historyAction==='undo'?'undone':'redone'):''),
        page&&s.fresh&&untitled(s.path)&&!s.pendingPath&&h('button',{type:'button',disabled:s.busy||s.composing,onClick:page.save,style:{color:'var(--dsw-alias-accent-primary,inherit)',textDecoration:'underline'}},t('nameSave')),
        s.path&&h('span',null,countText(s.text))))
  }
  return {inject:['slots','sidebarRightTabs','sidebarRight','remote','locale'],apply(ctx) {
    if(ctx.locale?.register){
      locale=ctx.locale
      ctx.effect(()=>locale.register('writingTogether',dictionary))
      translate=locale.bind('writingTogether')
    }
    if(remote){windowId=crypto.randomUUID();ready=connect(ctx,remote)}
    const key='dsh-writing',kind='writing'
    const side=ctx.sidebarRight
    const show=sid=>side.openTabIn(sid,kind)

    ctx.effect(()=>ctx.sidebarRightTabs.register({id:key,kind,multiple:true,title:()=> t('writing'),keepMounted:true,
      guide:[{id:'writing',order:40,title:()=> t('writing'),description:()=> t('guide'),icon}]}))
    ctx.effect(()=>ctx.sidebarRight.registerCloseHandler(kind,(sid,tab)=>{
      if(remote && tab)return closePage(sid,tab)
      const previous=new Set(ctx.sidebarRight.tabsIn(sid).map(t=>t.id))
      void editors.get(sid)?.close(()=>{
        if(!ctx.sidebarRight.tabsIn(sid).some(t=>t.kind!==kind&&!previous.has(t.id)))return show(sid)
      })
    }))
    const bindings=new Map(),listeners=new Set()
    const label=(sid,tab)=>'writing:tab:'+JSON.stringify([sid,tab.contentId])
    const tabs=sid=>side.tabsIn(sid).filter(t=>t.kind===kind)
    let tick=0
    function changed(){tick++;for(const fn of listeners)fn()}
    function subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)}
    function binding(sid,tab){
      const k=label(sid,tab)
      if(!bindings.has(k)||!bindings.get(k)&&tab.navigation?.params?.writing){
        let id=tab.navigation?.params?.writing
        try{id=window.localStorage.getItem(k)??id}catch{}
        bindings.set(k,id||'')
      }
      return bindings.get(k)
    }
    const find=(sid,id)=>tabs(sid).find(t=>binding(sid,t)===id)
    function assign(sid,tab,id){
      const k=label(sid,tab)
      bindings.set(k,id)
      try{window.localStorage.setItem(k,id)}catch{}
      changed()
    }
    function activate(sid,id,origin){
      const other=find(sid,id)
      if(other){
        if(origin && origin.id!==other.id && !binding(sid,origin))origin.actions.close()
        if(!side.isExpanded())side.toggleExpanded()
        side.focus(other.id)
      }else if(origin && !binding(sid,origin))assign(sid,origin,id)
      else{
        // DSH publishes the tab before its navigation record. Never cache an
        // unbound picker for a tab opened with a known manuscript identity.
        const before=new Set(tabs(sid).map(t=>t.contentId))
        side.openTabIn(sid,kind,{params:{writing:id}})
        const added=tabs(sid).filter(t=>!before.has(t.contentId))
        if(added.length===1)assign(sid,added[0],id)
      }
    }
    function dismiss(sid,id){
      const tab=find(sid,id)
      if(tab)return side.hide(tab.id)
    }
    function closePage(sid,tab){
      const id=binding(sid,tab)
      bindings.delete(label(sid,tab))
      changed()
      if(!id)return
      if(focusBySession.get(sid)===id)focusBySession.delete(sid)
      const key=bookKey(sid,id==='legacy'?undefined:id),m=editors.get(key)
      void m?.close(()=>activate(sid,id)).then(hidden=>{
        if(id!=='legacy'&&!find(sid,id)&&(hidden===true||!m.snapshot().dirty))editors.delete(key)
      })
    }
    function usePage(props){
      useLanguage()
      const {tab}=props.useTabInfo(),sid=props.sessionId
      useSyncExternalStore(subscribe,()=>tick)
      const id=binding(sid,tab)
      const m=editor(sid,id==='legacy'?undefined:id||undefined)
      return {sid,tab,id,m}
    }
    function Title(props){
      const {m,id,sid,tab}=usePage(props)
      const state=useSyncExternalStore(m.subscribe,m.snapshot)
      const [info,setInfo]=useState(null)
      useEffect(()=>{
        if(!id||state.path)return
        let live=true
        m.rpc('directory').then(r=>{if(live)setInfo(r.documents.find(d=>d.id===id))}).catch(()=>{})
        return ()=>{live=false}
      },[sid,id,state.path])
      const data=state.path?state:info??state
      const {dirty,error}=data
      const full=entry=>entry?.path&&[entry.workspaceId||entry.root,entry.path].filter(Boolean).join('/').replaceAll('\\','/')
      const path=full(data)
      const title=useRef(null)
      const parts=path?.split(/[\\/]/)??[]
      const siblings=tabs(sid).filter(other=>other.id!==tab.id).map(other=>{
        const key=bindings.get(label(sid,other))
        return key&&full(editors.get(bookKey(sid,key==='legacy'?undefined:key))?.snapshot())
      }).filter(Boolean)
      let n=1
      while(n<parts.length&&siblings.some(name=>name.split('/').slice(-n).join('/')===parts.slice(-n).join('/')))n++
      const short=parts.slice(-n).join('/')
      useLayoutEffect(()=>{
        if(!title.current||!props.useTabInfo)return
        const node=title.current
        const reveal=()=>{if(side.active?.()?.id===tab.id)node.scrollIntoView({block:'nearest',inline:'nearest'})}
        const observer=new ResizeObserver(reveal)
        observer.observe(window.document.documentElement)
        if(node.parentElement)observer.observe(node.parentElement)
        reveal()
        return ()=>observer.disconnect()
      },[id,path,dirty,error,tab.visible])
      return h('span',{ref:title,'data-content':tab.contentId,'data-writing-title':id,'aria-label':id&&path?[path,error?t('failed'):dirty?t('dirty'):''].join(' '):t('writing'),title:id?path:t('writing')},id&&path?
        (error?'⚠ ':dirty?'● ':'')+(short.length>38?short.slice(0,12)+'…'+short.slice(-25):short):t('writing'))
    }
    function RootChoice({roots,value,choose,disabled,label=t('workspaceFolder')}){
      if(!(roots?.length>1))return null
      return h('label',{style:{display:'grid',gap:5,minWidth:0}},label,
        h('select',{value,disabled,title:value,onChange:e=>choose(e.target.value),
          style:{width:'100%',minWidth:0,padding:'7px 10px',color:'inherit',font:'inherit',borderRadius:8,
            border:'1px solid var(--dsw-alias-border-l2,#8886)',background:'var(--dsw-alias-bg-layer-1,Canvas)'}},
          roots.map(root=>h('option',{key:root,value:root,title:root},folderLabel(roots,root)))))
    }
    function Destination({page,choice,m}){
      const [selected,choose]=useState()
      const root=selected??choice.root
      const source=choice.kind==='create'?null:choice.source
      const state=useSyncExternalStore(m.subscribe,m.snapshot)
      const stale=source&&changedFile(source,state)
      const label=t(source?'copy':'create')
      return h(Modal,{open:true,title:label,closeLabel:t('close'),onClose:()=>{if(!page.busy)page.options(null)},
        footer:h('div',{style:row},h(Button,{'data-modal-autofocus':'',disabled:page.busy,onClick:()=>page.options(null)},t('cancel')),
          choice.issue?h(Button,{disabled:page.busy||!!stale,onClick:()=>page.act(choice.kind,{...choice.opts,source,reloadRoots:true})},t('reloadRoots')):
          h(Button,{...primary,disabled:page.busy||!!stale||!root,onClick:()=>page.act(choice.kind,{...choice.opts,root,source})},label))},
        h('div',{style:{display:'grid',gap:14,minWidth:0}},
          source&&h(FileIdentity,{state:source,roots:choice.roots,label:t('sourceDraft')}),
          h(RootChoice,{roots:choice.roots,value:root,choose,disabled:page.busy,label:t('targetFolder')}),
          root&&h('div',{style:{fontSize:12,marginTop:-8,overflowWrap:'anywhere',color:'var(--dsw-alias-label-secondary)'}},choice.roots.length===1&&t('targetFolder')+' · ',root),
          choice.issue?h('div',{role:'alert'},t(choice.issue)):source&&h('div',{style:{fontSize:13}},t('copyPlan')),
          stale&&h('div',{role:'alert'},t('reviewSource'))),
        page.error&&h('div',{role:'alert'},message(page.error)))
    }
    function Picker({page,m}){
      const [directory,choose]=useState(()=>m.snapshot().workspaceId||undefined)
      const [query,search]=useState(''),[catalog,set]=useState(null),[version,reload]=useState(0)
      const [cursor,move]=useState(0),[limit,more]=useState(80)
      const searchBox=useRef(null),selectedPath=useRef(null)
      const [failed,setFailed]=useState('')
      const listId='kw-'+page.uid
      const origin=useSyncExternalStore(m.subscribe,m.snapshot)
      useEffect(()=>{
        let live=true
        Promise.all([m.rpc('catalog',{root:directory,prefer:true}),m.rpc('directory')]).then(([data,{documents,recoveries}])=>{
          if(live)set({...data,documents,recoveries})
        },()=>{if(live)set(false)})
        return ()=>{live=false}
      },[version,directory])
      const docs=(catalog?.documents??[]).filter(d=>!d.root||d.root===catalog.root)
      const currentFile=locationOf(origin,catalog?.roots)
      const paths=catalog?.paths??[]
      const items=paths.map(path=>({path,id:docs.find(d=>!d.fresh&&d.path===path)?.id}))
      items.push(...docs.filter(d=>d.fresh&&d.dirty||d.pending&&!paths.includes(d.path)).map(d=>({...d,recovery:true})))
      const shown=items.filter(d=>d.path.toLowerCase().includes(query.toLowerCase()))
        .map(d=>({...d,opened:!!d.id&&!!find(page.sid,d.id)}))
        .sort((a,b)=>Number(!!b.recovery)-Number(!!a.recovery)||Number(b.opened)-Number(a.opened)||
          a.path.split('/').pop().localeCompare(b.path.split('/').pop(),lang(),{numeric:true})||a.path.localeCompare(b.path,lang(),{numeric:true}))
      const index=Math.min(cursor,shown.length-1)
      useLayoutEffect(()=>{
        if(!catalog)return
        const i=shown.findIndex(d=>d.path===selectedPath.current)
        if(i>=0){move(i);more(Math.max(limit,i+1))}
        else move(Math.max(0,index))
      },[catalog])
      useLayoutEffect(()=>{
        searchBox.current?.parentNode?.querySelector('[data-current=true]')?.scrollIntoView({block:'nearest'})
      },[index,catalog,query])
      const refresh=()=>{if(catalog===false)choose(undefined);selectedPath.current=shown[index]?.path;reload(version+1);searchBox.current.focus();page.clearError();setFailed('')}
      const select=d=>{
        if(!d||page.busy)return
        move(shown.indexOf(d));setFailed(d.path);searchBox.current.focus()
        page.choose(d.path,d.recovery?d.id:undefined,catalog.root)
      }
      const button=(name,fn,extra={})=>h(Button,{type:'button',onClick:fn,...extra},name)
      const filter=q=>{page.clearError();setFailed('');search(q);move(0);more(80);searchBox.current.focus()}
      return h('section',{className:'kw-pane kw-library','aria-label':t('picker'),onKeyDown:e=>{
        if(e.nativeEvent.isComposing||e.target?.tagName==='SELECT')return
        if(e.key==='Escape'){e.stopPropagation();if(query)filter('');else if(page.id)page.back()}
      }},
        h('style',null,`
          .kw-library{display:flex;flex-direction:column;box-sizing:border-box;padding:16px;height:100%;gap:12px;font-size:14px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base)}
          .kw-library h2{font-size:17px;margin:0}.kw-library input{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2,#8886);border-radius:9px;background:var(--dsw-alias-bg-layer-1,Canvas);padding:9px 10px;color:inherit;font:inherit}
          .kw-library button{cursor:pointer;color:inherit;border:0;border-radius:8px;padding:7px;background:transparent;font:inherit}
          .kw-library .kw-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-inverted);padding:8px 13px}
          .kw-library .kw-drafts{flex:1;min-height:0;overflow:auto;text-align:left;margin:0}
          .kw-library .kw-drafts button{display:flex;width:100%;justify-content:space-between;align-items:center;text-align:left;padding:10px;gap:6px}
          .kw-library button:not(.kw-primary):hover,.kw-library button[data-current=true]{background:var(--dsw-alias-interactive-bg-hover,#8882)}
          .kw-library.kw-pane .kw-drafts button[data-current=true]{background:color-mix(in srgb,var(--dsw-alias-label-primary) 11%,var(--dsw-alias-bg-base));outline:2px solid var(--dsw-alias-label-secondary);outline-offset:-2px}
          .kw-library .kw-drafts button>small{flex-shrink:0;max-width:40%}
          .kw-library [role=alert]{overflow-wrap:anywhere;color:var(--dsw-alias-state-error-primary);padding:6px}
          .kw-library :is(input,button):focus-visible{outline:2px solid var(--dsw-alias-label-secondary);outline-offset:-2px}
          .kw-library small{display:block;color:var(--dsw-alias-label-secondary);font-size:12px;margin-top:4px;max-width:100%;overflow-wrap:anywhere;white-space:normal}
          .kw-library button span{overflow-wrap:anywhere;white-space:normal}
        `),
        h('div',{style:row},page.id&&button(t('back',{name:[currentFile.folder,currentFile.name].filter(Boolean).join(' / ')}),page.back,{title:currentFile.full,style:{minWidth:0,overflowWrap:'anywhere'}}),
          h('div',{style:{marginLeft:'auto'}},button(t('create'),()=>page.act('create',{root:catalog.root}),{...primary,disabled:page.busy||!catalog?.root}))),
        h(RootChoice,{roots:catalog?.roots,value:catalog?.root,disabled:page.busy,choose:root=>{
          set(null);choose(root);filter('');page.clearError()
        }}),
        catalog?.recoveries?.map(d=>h(Button,{key:d.id,disabled:page.busy,onClick:()=>page.choose(d.path,d.id,d.root)},
          t('drafts')+' · '+d.root+' / '+d.path)),
        page.id&&origin.error&&h('small',{role:'alert'},message(origin.status)),
        h('div',{style:{...row,justifyContent:'space-between'}},h('h2',null,t('library')),button(t('refresh'),refresh)),
        h('input',{ref:searchBox,'aria-controls':listId,'aria-activedescendant':index>=0?listId+'-'+index:undefined,'aria-label':t('search'),placeholder:t('filter'),value:query,autoFocus:true,onChange:e=>filter(e.target.value),
          onKeyDown:e=>{
            if(e.nativeEvent.isComposing)return
            if(e.key==='Enter'){e.preventDefault();select(shown[index])}
            if(['ArrowUp','ArrowDown'].includes(e.key)){
              e.preventDefault()
              const n=Math.max(0,Math.min(shown.length-1,cursor+(e.key==='ArrowUp'?-1:1)))
              move(n);more(Math.max(limit,n+1))
              const el=e.currentTarget
              requestAnimationFrame(()=>el.parentNode?.querySelector('[data-current=true]')?.scrollIntoView({block:'nearest'}))
            }
          }}),
        page.error&&!failed&&h('div',{role:'alert'},message(page.error)),
        (catalog===false||catalog?.partial)&&h('div',{role:'alert'},catalog?t('partial'):t('workspaceError'),button(t('retry'),refresh)),
        catalog===null?t('loading'):catalog&&!shown.length?query?h('div',null,t('none'),button(t('clear'),()=>filter(''))):t('noFiles'):null,
        h('div',{className:'kw-drafts',id:listId,role:'listbox','aria-label':t('library')},shown.slice(0,limit).map((d,i)=>{
          const parts=d.path.split('/'),name=parts.pop()
          const error=failed===d.path&&page.error
          return h('div',{key:d.id||d.path,role:'presentation'},
            d.recovery&&!i&&h('strong',null,t('drafts')),
            !d.recovery&&shown[i-1]?.recovery&&h('strong',null,t('library')),
            h('button',{type:'button',role:'option',id:listId+'-'+i,'aria-selected':index===i,title:d.path,disabled:page.busy,'data-current':index===i,onClick:()=>select(d)},
              h('span',null,name,h('small',null,d.preview||parts.join(' / ')||t('root'))),
              h('small',null,d.pending?t('pending'):d.id&&d.id===page.id?t('current'):d.recovery?t('continue'):d.opened?t('opened'):'')),
            error&&h('div',{role:'alert'},openError(name,error),button(t('reload'),refresh)))
        }),shown.length>limit&&button(t('moreRows'),()=>more(limit+80))))
    }
    function NameDialog({page,m,kind}){
      const s=m.snapshot(),saving=kind==='name'
      const leaf=s.path.split(/[\\/]/).pop()
      const suggestion=/^#\s+(.+)$/m.exec(s.text)?.[1].trim().replace(/[<>:"/\\|?*]/g,'').slice(0,80)
      const [name,type]=useState(untitled(leaf)?suggestion||'':leaf.replace(/\.(md|txt)$/i,''))
      const field=useRef(null)
      useEffect(()=>{
        const timer=setTimeout(()=>{field.current?.focus();field.current?.select()},60)
        return ()=>clearTimeout(timer)
      },[])
      const [invalid,validate]=useState('')
      const disabled=page.busy
      const problem=()=>!name.trim()?'required':/[\\/]/.test(name)?'noPath':
        untitled(name)||name.trim().length>250||/[<>:"|?*\x00-\x1f]|^[.]|[.]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name.trim())?'invalid':''
      const submit=()=>{const issue=problem();validate(issue);if(!disabled&&!issue)page.act(kind,{name:name.trim()})}
      const available=page.error?.match(/可用名称 (.+)$/)?.[1]
      const update=value=>{type(value);validate('');page.clearError()}
      const cancel=()=>{if(!page.busy)page.options(null)}
      const footer=h('div',{style:row},h(Button,{disabled:page.busy,onClick:cancel},t('cancel')),
        h(Button,{...primary,disabled,onClick:submit},saving?t('save'):t('rename')))
      return h(Modal,{open:true,title:saving?t('nameTitle'):t('rename'),closeLabel:t('close'),onClose:cancel,footer,onKeyDownCapture:e=>{if(e.nativeEvent.isComposing)e.stopPropagation()}},
        h('div',{style:{display:'grid',gap:10,minWidth:0,fontSize:14}},
          s.workspaceId&&h('div',{style:{fontSize:13,overflowWrap:'anywhere',color:'var(--dsw-alias-label-secondary)'}},
            h('strong',null,t('targetFolder')),h('div',null,[s.workspaceId,...pathParts(s.path).slice(0,-1)].join(' / '))),
          h('label',{style:{display:'grid',gap:7}},t('name'),
            h(Input,{ref:field,'aria-invalid':!!(invalid||page.error),'aria-describedby':'kw-invalid-'+page.uid,'aria-label':t('name'),placeholder:t('example'),value:name,onChange:e=>update(e.target.value),
              onKeyDown:e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();submit()}}})),
          s.fresh&&h('small',{style:{color:'var(--dsw-alias-label-secondary)'}},t('formatHint')),
          suggestion&&name!==suggestion&&h(Button,{onClick:()=>update(suggestion)},t('useTitle',{name:suggestion})),
          (page.error||invalid)&&h('div',{role:'alert',id:'kw-invalid-'+page.uid,style:{color:'var(--dsw-alias-state-error-primary,#b84830)'}},page.error?message(page.error):t(invalid)),
          available&&h(Button,{onClick:()=>update(available)},t('suggest',{name:available}))))
    }
    function Page(props){
      const {sid,tab,id,m}=usePage(props)
      const [picking,pick]=useState(false)
      const firstFocus=useRef(0)
      const version=useSyncExternalStore(subscribe,()=>tick)
      useEffect(()=>{
        if(!id||!tab.visible||picking||pendingFocus.get(sid)!==id)return
        function focusBlank(){
          if(!m.snapshot().path)return
          const ticket=++firstFocus.current
          requestAnimationFrame(()=>{
            if(ticket!==firstFocus.current||pendingFocus.get(sid)!==id)return
            const body=container.current?.querySelector('.cm-content,textarea')
            if(!body?.getClientRects().length||side.active?.()?.id!==tab.id)return
            body.focus({preventScroll:true})
            pendingFocus.delete(sid)
          })
        }
        focusBlank()
        return m.subscribe(focusBlank)
      },[id,m,tab.visible,picking,version])
      useLayoutEffect(()=>{
        if(tab.visible&&side.active?.()?.id===tab.id)focus(sid,id)
        if(id)m.expose(tab.visible&&!picking)
      },[sid,id,tab.visible,picking])
      useEffect(()=>{
        let previous=m.snapshot().path,undo=m.snapshot().canUndo,redo=m.snapshot().canRedo
        return m.subscribe(()=>{
          const next=m.snapshot()
          if(previous!==next.path||undo!==next.canUndo||redo!==next.canRedo)feeds.get(sid)?.refresh()
          undo=next.canUndo;redo=next.canRedo
          if(previous!==next.path){previous=next.path;changed()}
        })
      },[m])
      useEffect(()=>{
        if(!id){
          // Only a single, unbound 0.4.0 tab can adopt the old session row.
          let live=true
          if(tabs(sid).length===1)m.rpc('snapshot').then(r=>{
            if(live && !binding(sid,tab) && r.state.path && !r.hidden && tabs(sid).length===1)assign(sid,tab,'legacy')
          }).catch(()=>{})
          return ()=>{live=false}
        }
        assign(sid,tab,id)
        if(id!=='legacy')return m.watch(()=>activate(sid,id),()=>dismiss(sid,id))
      },[sid,id,tab.contentId])
      const [modal,setModal]=useState(null),[error,fail]=useState(''),[busy,lock]=useState(false)
      const serial=useRef(0),running=useRef(false),container=useRef(null)
      const options=value=>{
        fail('');setModal(value)
        if(!value&&(modal==='name'||modal==='rename'))requestAnimationFrame(()=>container.current?.querySelector('.cm-content,textarea')?.focus({preventScroll:true}))
      }
      const pickPage=value=>{serial.current++;fail('');pick(value)}
      const back=()=>{
        pickPage(false)
        requestAnimationFrame(()=>container.current?.querySelector('.cm-content, textarea')?.focus({preventScroll:true}))
      }
      async function act(kind,opts={}){
        if(running.current)return
        if(kind==='read'){pickPage(true);return}
        if((kind==='name'||kind==='rename')&&!opts.name){options(kind);return}
        const n=++serial.current
        const current=()=>serial.current===n && tabs(sid).some(t=>t.id===tab.id)&&binding(sid,tab)===id
        running.current=true
        lock(true);fail('')
        try{
          let target
          let before=m.snapshot()
          if(kind==='copy'&&before.saving&&!opts.source&&!opts.initial){
            // Pin the version from the in-flight save without starting another one.
            const saved=await m.pendingSave()
            if(!current())return
            const latest=m.snapshot()
            if(!saved)throw Error(latest.saveError||latest.status)
            if(latest.dirty||changedFile({...before,version:latest.version},latest))throw Error('版本已变化，请重新核对。')
            before=latest
          }
          if(['copy','create','rescue','rescueCurrent'].includes(kind)&&opts.root===undefined){
            // A directory lookup has no write receipt. Keep the original source
            // across explicit reloads, even if only one folder remains.
            const source=opts.source??before
            const result=await m.rpc('roots').catch(()=>null)
            if(!current())return
            const roots=result?.roots
            const valid=Array.isArray(roots)&&roots.every(root=>typeof root==='string'&&root.length)
            if(!valid||!roots.length){
              options({kind,opts,source,roots:[],issue:valid?'noRoots':'rootsError'})
              return
            }
            const detached=source.workspaceId&&!roots.includes(source.workspaceId)
            if(opts.reloadRoots||detached||roots.length>1&&['copy','create'].includes(kind)){
              options({kind,opts:detached?{...opts,diskVersion:undefined}:opts,roots,source,root:roots.includes(source.workspaceId)?source.workspaceId:roots[0]})
              return
            }
            if(kind!=='create'&&changedFile(source,m.snapshot()))throw Error('版本已变化，请重新核对。')
            opts={...opts,root:source.workspaceId??roots[0]}
          }
          if(opts.source&&changedFile(opts.source,m.snapshot()))throw Error('版本已变化，请重新核对。')
          if(opts.initial){
            const now=opts.diskVersion!==undefined?await m.rpc('disk',{path:before.path}):null
            if(now&&now.version!==opts.diskVersion){
              if(opts.source)throw Error('版本已变化，请重新核对。')
              opts.onChanged(now)
              return
            }
            const latest=m.snapshot()
            if(!current()||changedFile(opts.initial,latest))throw Error('版本已变化，请重新核对。')
          }
          if(kind==='discard'&&opts.candidate)await m.discardStash()
          else if(kind==='restoreLocal')await m.recoverStash(false)
          else if(kind==='restore'||kind==='discard'){
            const disk=opts.diskVersion===undefined?await m.rpc('disk',{path:before.path}):null
            if(before.text!==m.snapshot().text||before.path!==m.snapshot().path)throw Error('版本已变化，请重新核对。')
            await m.file('resolve',{text:before.text,discard:kind==='discard',version:disk?.version??opts.diskVersion})
          }
          else if(kind==='overwrite'){
            if(!await m.confirmSave())throw Error(m.snapshot().status)
          }
          else if(kind==='readPath')target=opts.id??(await m.rpc('openDocument',{path:opts.path,root:opts.root})).documentId??'legacy'
          else if(kind==='create')target=(await m.rpc('newDraft',{locale:lang(),root:opts.root})).documentId
          else if(kind==='rescue'||kind==='rescueCurrent'){
            const {recoveryConflict:stash,text,path}=m.snapshot()
            const copy=await m.rpc('rescue',{path,root:opts.root,text:kind==='rescue'?stash.text:text})
            if(kind==='rescue'&&m.snapshot().recoveryConflict===stash)await m.discardStash()
            target=copy.documentId
          }
          else if(kind==='acknowledge')await m.file(kind,opts)
          else if(kind==='name'&&m.snapshot().fresh)await m.file('save',opts)
          else if(kind==='rename'||kind==='name'){
            const extension=m.snapshot().fresh?opts.name.match(/\.(md|txt)$/i)?.[0]:undefined
            await m.file('rename',{...opts,extension})
          }else if(kind==='copy')target=(await m.file('duplicate',{locale:lang(),root:opts.root,diskVersion:opts.diskVersion})).copyId
          if(!current())return
          options(null)
          if(target){
            pick(false)
            if(side.active?.()?.id!==tab.id)return
            pendingFocus.set(sid,target);changed()
            activate(sid,target,tab)
          }
        }catch(e){if(current())fail(kind==='readPath'?e.code||'unknown':e.message)}
        finally{running.current=false;lock(false)}
      }
      const save=()=>{
        const s=m.snapshot()
        if(!s.busy&&!s.composing&&!s.nativeConflict){
          if(s.review&&!s.fresh&&s.dirty)options('overwrite')
          else if(untitled(s.path))options('name')
          else void m.save()
        }
      }
      const inputActions={insertQuote:(text,summary)=>{
        const {selected,composing,path,text:body}=m.snapshot()
        if(!tab.visible||!m.visible()||composing||!selected||selected.start===selected.end)return false
        const marker=text.slice(text.lastIndexOf('\n')+1)
        if(!marker.endsWith(' '+m.revision()+' '+selected.start+'-'+selected.end+']'))return false
        if(!props.inputActions?.insertQuote(text,summary))return false
        if(!sources.has(sid))sources.set(sid,new Map())
        const entries=sources.get(sid)
        entries.set(marker,{id,path,revision:m.revision(),start:selected.start,raw:body.slice(selected.start,selected.end),preview:summary.detail})
        if(entries.size>24)entries.delete(entries.keys().next().value)
        changed()
        if(side.isFullscreen?.()){
          returnTo.set(sid,id)
          side.exitFullscreen()
          if(side.isFullscreen())side.toggleExpanded()
          changed()
        }
        requestAnimationFrame(()=>props.inputActions.focus?.())
        return true
      }}
      const roots=tabs(sid).map(other=>{
        const key=bindings.get(label(sid,other))
        return key&&editors.get(bookKey(sid,key==='legacy'?undefined:key))?.snapshot().workspaceId
      }).filter(Boolean)
      const page={id,sid,roots,uid:tab.contentId,save,clearError:()=>fail(''),act,options,error,modal,busy,back,pick:pickPage,choose:(path,id,root)=>act('readPath',{path,id,root})}
      return h('div',{ref:container,onKeyDownCapture:e=>{
        if(id&&!picking&&!modal&&(e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'&&!e.altKey&&!e.shiftKey){
          e.preventDefault();e.stopPropagation();if(!e.nativeEvent.isComposing)save()
        }
      },onFocusCapture:()=>focus(sid,id),onPointerDownCapture:()=>focus(sid,id),'data-writing':id,style:{height:'100%'}},
        id&&h('div',{hidden:picking,style:{height:'100%'}},h(Body,{...props,inputActions,key:id,m,page})),
        (!id||picking)&&h(Picker,{page,m}),
        modal&&typeof modal==='object'?h(Destination,{page,choice:modal,m}):modal&&h(['compare','discard','overwrite'].includes(modal)?SafetyDialog:NameDialog,{page,m,kind:modal}))
    }
    function slot(name,attrs,component) {
      ctx.effect(()=>ctx.slots.inject(name,()=>ctx.slots.register({name,...attrs},component)))
    }
    slot('sidebar.right.pane.tab',{key},remote?Page:Body)
    slot('sidebar.right.pane.tab.title',{key},remote?Title:({sessionId})=>{
      const m=editor(sessionId)
      const {path}=useSyncExternalStore(m.subscribe,m.snapshot)
      return h('span',{title:path},path.split(/[\\/]/).pop()||t('writing'))
    })
    const focusBySession=new Map(),pendingFocus=new Map(),returnTo=new Map(),sources=new Map()
    function focus(sid,id){focusBySession.set(sid,id)}
    // The input slot supplies send events only. Never mount a control in the composer.
    function SubmissionObserver({sessionId:sid,useSession,useInput}){
      useLanguage()
      useSyncExternalStore(subscribe,()=>tick)
      const pending=useSession(s=>s.pendingSubmissions)
      const phase=useInput(s=>s.phase)
      const sent=useRef(new Set()),capture=useRef(null)
      function snapshot(){
        const ids=new Set(tabs(sid).map(t=>binding(sid,t)).filter(Boolean))
        const active=focusBySession.get(sid)
        const id=active===undefined&&ids.size===1?[...ids][0]:active
        const targetId=ids.has(id)?id:null
        const target=targetId&&editor(sid,targetId==='legacy'?undefined:targetId)
        return {targetId,windowId,pristine:!!target?.snapshot().pristine,sentRevision:target?.revision()}
      }
      useLayoutEffect(()=>{
        if(phase==='sending'&&capture.current?.sid!==sid)capture.current={sid,data:snapshot()}
        for(const echo of pending??[]){
          if(sent.current.has(echo.requestId))continue
          sent.current.add(echo.requestId)
          const data=capture.current?.sid===sid?capture.current.data:snapshot()
          capture.current=null
          void editor(sid).rpc('submitted',{...data,rpcId:echo.requestId}).catch(()=>{})
        }
        if(phase==='plain')capture.current=null
      },[pending,phase,sid])
      const id=returnTo.get(sid)
      return id&&find(sid,id)&&!side.isFullscreen()?h(Button,{onClick:()=>{
        returnTo.delete(sid);pendingFocus.set(sid,id);activate(sid,id);side.enterFullscreen();changed()
      }},t('returnWriting')):null
    }
    async function showDocument(sid,id='legacy'){
      activate(sid,id,find(sid,''))
      const m=editor(sid,id==='legacy'?undefined:id)
      for(let i=0;i<55;i++){
        if(m.visible())return true
        await new Promise(resolve=>setTimeout(resolve,32))
      }
      return false
    }

    // Only expose locations registered by this window and still in the host draft.
    // The host remains the sole owner of the quote chips and their removal.
    function QuoteSources({sessionId:sid,useInput}){
      useLanguage()
      useSyncExternalStore(subscribe,()=>tick)
      const draft=useInput(s=>s.draft)
      const [lost,miss]=useState('')
      const entries=sources.get(sid)
      if(!entries?.size||!draft)return null
      const items=[...entries].filter(([marker])=>draft.includes(marker))
        .sort(([a],[b])=>draft.indexOf(a)-draft.indexOf(b))
      if(!items.length)return null
      async function locate(marker,source){
        const {id,revision,raw}=source
        const m=editor(sid,id==='legacy'?undefined:id)
        await m.refresh()
        const {text}=m.snapshot()
        const same=revision===m.revision()
        const start=same?source.start:text.indexOf(raw)
        if(start<0||!raw||text.slice(start,start+raw.length)!==raw||!same&&start!==text.lastIndexOf(raw)){
          miss(marker);return
        }
        if(!await showDocument(sid,id)||m.snapshot().text!==text){miss(marker);return}
        const mark={start,end:start+raw.length}
        m.set({mark})
        requestAnimationFrame(()=>m.reveal())
        setTimeout(()=>{if(m.snapshot().mark===mark)m.set({mark:null})},1800)
        miss('')
      }
      return h('div',{style:{maxHeight:'22vh',overflow:'auto',fontSize:12,overflowWrap:'anywhere'}},
        items.map(([marker,source])=>{
          const {id,path,preview}=source
          const name=editors.get(bookKey(sid,id==='legacy'?undefined:id))?.snapshot().path||path
          return h('details',{key:marker},
            h('summary',{style:{cursor:'pointer'}},name,' · ',t('locate')),
            h('div',{style:{whiteSpace:'pre-wrap'}},preview),
            h(Button,{onClick:()=>locate(marker,source)},t('locate')),
            lost===marker&&h('span',{role:'status'},t('lost')))
        }))
    }
    if(remote)slot('conversation.composer.dock',{id:key},QuoteSources)
    // Completed chat turns and native writes share the host turn/start sequence.
    const feeds=new Map()
    function feed(sid){
      if(!feeds.has(sid)){
        const subs=new Set()
        let rows=[],timer,request=0
        const refresh=()=>{
          clearTimeout(timer)
          const n=++request
          timer=setTimeout(async()=>{
            if(!subs.size)return
            try{
              const data=await editor(sid).rpc('changes')
              if(n!==request)return
              // Hand edits can invalidate undo without erasing the original comparison.
              const merged=new Map(rows.map(r=>[r.turnId+'/'+r.id,{...r,expired:true}]))
              for(const r of data.changes){
                const key=r.turnId+'/'+r.id,old=merged.get(key)
                merged.set(key,{...r,edits:old?.edits.length===r.edits.length?old.edits:r.edits})
              }
              rows=[...merged.values()].slice(-60)
              subs.forEach(fn=>fn())
            }catch{ /* A missing history must not affect the conversation. */ }
          },100)
        }
        feeds.set(sid,{refresh,snapshot:()=>rows,subscribe:fn=>{
          subs.add(fn);refresh()
          return ()=>{subs.delete(fn);if(!subs.size){clearTimeout(timer);rows=[]}}
        }})
      }
      return feeds.get(sid)
    }
    function Change({sid,record}){
      const [open,toggle]=useState(false),[lost,miss]=useState(false)
      const {id,path,edits,undone}=record
      const locate=async()=>{
        if(record.expired){miss(true);return}
        const m=editor(sid,id==='legacy'?undefined:id)
        await m.refresh()
        const {text,path:actual}=m.snapshot()
        const matches=edits.map(e=>undone?e.before:e.after).filter(Boolean)
        const snippet=matches.find(part=>text.includes(part)&&text.indexOf(part)===text.lastIndexOf(part))
        if(!snippet||path!==actual){miss(true);return}
        const start=text.indexOf(snippet)
        if(!await showDocument(sid,id)||m.snapshot().text!==text||m.snapshot().path!==path){miss(true);return}
        const mark={start,end:start+snippet.length}
        m.set({mark})
        requestAnimationFrame(()=>m.reveal())
        setTimeout(()=>{if(m.snapshot().mark===mark)m.set({mark:null})},1800)
        miss(false)
      }
      const excerpt=key=>h('div',{style:{whiteSpace:'pre-wrap',maxHeight:180,overflow:'auto',padding:'6px 10px',borderRadius:6,background:'var(--dsw-alias-interactive-bg-hover)',marginBlock:4}},edits.map(e=>e[key+'Excerpt']??e[key]).join('\n…\n')||'—')
      return h('section',{style:{fontSize:13,overflowWrap:'anywhere',paddingBlock:8,borderTop:'1px solid var(--dsw-alias-border-l1)'}},
        h('strong',null,path),open&&h('div',null,h('small',null,t('before')),excerpt('before'),h('small',null,t('after'))),
        excerpt('after'),h('div',{style:row},
          h(Button,{onClick:locate},t(undone?'viewOriginal':'viewChange')),
          h(Button,{'aria-expanded':open,onClick:()=>toggle(!open)},t(open?'collapse':'compareAI'))),
        lost&&h('small',{role:'status'},t('lost')))
    }
    function TurnChanges({sessionId:sid,turn}){
      useLanguage()
      const source=feed(sid)
      const rows=useSyncExternalStore(source.subscribe,source.snapshot)
      return rows.filter(r=>r.turnId===sid+':'+turn?.start?.seq).map(record=>h(Change,{key:record.id,sid,record}))
    }
    if(remote)slot('conversation.chat.turnTail',{id:key},TurnChanges)
    if(remote)slot('conversation.input.left',{id:key},SubmissionObserver)
    function Entry({sessionId,useSessionStatus}) {
      const running=useSessionStatus(status=>status.get(sessionId)?.running)
      useEffect(()=>{
        const m=editor(sessionId)
        if(remote)return m.watch(id=>showDocument(sessionId,id),()=>dismiss(sessionId,'legacy'),()=>activate(sessionId,'legacy'))
        return m.watch?.(()=>show(sessionId),async()=>{
          for(const tab of ctx.sidebarRight.tabsIn(sessionId).filter(t=>t.kind===kind))
            await ctx.sidebarRight.closeIn(sessionId,tab.id)
        },()=>{
          if(!ctx.sidebarRight.tabsIn(sessionId).some(t=>t.kind===kind))return show(sessionId)
        })
      },[sessionId])
      useEffect(()=>{if(!running)void editor(sessionId).refresh()},[sessionId,running])
      return null
    }
    slot('conversation.session.header.actions',{id:key},Entry)
    slot('conversation.hero.options',{id:key},Entry)
    slot('sidebar.right.tab.document.actions',{id:key},({sessionId,absolutePath})=>{
      useLanguage()
      return /\.(md|txt)$/i.test(absolutePath)?h('button',{type:'button','aria-label':t('edit'),onClick:async()=>{
        const m=editor(sessionId)
        if(remote){
          const r=await m.rpc('openDocument',{path:absolutePath})
          const target=r.documentId??'legacy';pendingFocus.set(sessionId,target);changed()
          return activate(sessionId,target,find(sessionId,''))
        }
        await m.run({action:'open',path:absolutePath},()=>show(sessionId))
      }},t('edit')):null})
    const warn=e=>{
      if([...editors.values()].some(m=>m.snapshot().dirty)){e.preventDefault();e.returnValue=''}
    }
    window.addEventListener('beforeunload',warn)
    const flush=()=>editors.forEach(m=>m.flushStash())
    window.addEventListener('pagehide',flush)
    ctx.on('dispose',()=>{
      flush()
      window.removeEventListener('pagehide',flush)
      window.removeEventListener('beforeunload',warn)
    })
  }}
}
