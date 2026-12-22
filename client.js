import {createEditor,mapSelection} from './editor.mjs'
import * as WritingMarkdown from './markdown/editor.mjs'

export function createClient(require, makeEditor=createEditor, window=globalThis.window) {
  const {createElement:h,useLayoutEffect,useEffect,useRef,useState,useSyncExternalStore}=require('react')
  // Older loaders and React-only test hosts expose no UI module.
  let ui
  try { ui=require('@deepseek-ai/dsh-client-ui-primitives/client') } catch {}
  const {Button='button',Input='input',Menu,Modal,Tooltip}=ui??{}
  const primary={className:'kw-primary',...(Button!=='button'&&{variant:'primary'})}
  const actions=[{id:'create',label:'新建文稿'},{id:'read',label:'打开文稿'},{id:'copy',label:'另存副本'}]
  const menuLabel='文稿更多操作'
  // Menu has no label prop. Its portaled list mounts after positioning.
  function labelMenu(node){node?.closest('[role="menu"]')?.setAttribute('aria-label',menuLabel)}
  const menuItems=Menu&&actions.map(action=>({...action,label:h('span',{ref:labelMenu},action.label)}))
  const editors=new Map()
  function editor(sessionId) {
    if(!editors.has(sessionId)) editors.set(sessionId,makeEditor(sessionId))
    return editors.get(sessionId)
  }
  const icon=({size=22,className})=>h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.7,strokeLinecap:'round',strokeLinejoin:'round',className,'aria-hidden':true},h('path',{d:'M12 19h7 M16.5 3.5l4 4L9 19l-5 1 1-5z M14.5 5.5l4 4'}))
  const row={display:'flex',alignItems:'center',gap:8,flexWrap:'wrap'}
  // Match Harness message-quotes. Its action component is private to chat slots.
  // Quote insertion and rendering still use the host inputActions.insertQuote API.
  function QuoteAction({anchor,disabled,onClick}) {
    return h('div',{ref:anchor,className:'ka-writing-quote',style:{position:'absolute',zIndex:2,visibility:'hidden'}},
      h('button',{type:'button',className:'ka-writing-quote-action',disabled,'aria-label':'引用文本',onPointerDown:e=>e.preventDefault(),onClick},'引用文本'))
  }
  function Toolbar({m,s}) {
    const [panel,setPanel]=useState(null),[path,setPath]=useState(''),[error,setError]=useState('')
    const trigger=useRef(null),field=useRef(null),returnFocus=useRef(null)
    const locked=s.busy||s.composing
    const defaultCopy=()=>s.path.replace(/(\.[^.]+)$/,'-副本$1')
    const openPanel=(kind,button)=>{returnFocus.current=button??trigger.current;setError('');setPath(kind==='copy'?defaultCopy():'');setPanel(kind)}
    const closePanel=()=>{setPanel(null);setTimeout(()=>(returnFocus.current??trigger.current)?.focus(),0)}
    useLayoutEffect(()=>{if(!Modal&&panel&&panel!=='menu')field.current?.focus()},[panel])
    useEffect(()=>{
      if(!panel||(panel==='menu'?Menu:Modal))return
      const onKeyDown=e=>{if(e.key==='Escape'){e.preventDefault();closePanel()}}
      window.addEventListener('keydown',onKeyDown)
      return ()=>window.removeEventListener('keydown',onKeyDown)
    },[panel])
    async function submitPanel(){
      const target=path.trim();if(!target){setError('请输入文稿路径');return}
      const ok=await m.open(panel==='copy'?'copy':panel,target)
      if(ok)closePanel();else setError(m.snapshot().status||'操作失败')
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
    const more=item('更多','M5 12h.01 M12 12h.01 M19 12h.01',()=>{
      returnFocus.current=trigger.current
      setPanel(panel==='menu'?null:'menu')
    },locked,'新建、打开或另存文稿',trigger)
    function dialog(){
      if(!panel||panel==='menu')return null
      const title=actions.find(action=>action.id===panel).label
      const label=panel==='copy'?'副本文件名':'文稿路径'
      const content=h('label',null,label,h(Input,{ref:field,'aria-label':label,'data-modal-autofocus':'',value:path,
        onChange:e=>{setPath(e.target.value);setError('')},
        onKeyDown:e=>{if(e.key==='Enter'&&!e.nativeEvent?.isComposing){e.preventDefault();void submitPanel()}}}))
      const alert=error&&h('p',{role:'alert'},error)
      const footer=h('div',{style:{display:'flex',justifyContent:'flex-end',gap:8}},
        h(Button,{type:'button',onClick:closePanel},'取消'),
        h(Button,{type:'button',...primary,onClick:()=>void submitPanel()},'确认'))
      return Modal?h(Modal,{open:true,title,closeLabel:'关闭',onClose:closePanel,footer},content,alert)
        :h('div',{role:'dialog','aria-label':title,style:{...overlay,zIndex:6,padding:12,minWidth:240}},content,alert,footer)
    }
    const overlay={position:'absolute',right:16,top:48,zIndex:5,padding:6,borderRadius:10,
      background:'var(--dsw-alias-bg-layer-1,Canvas)',boxShadow:'var(--dsw-elevation-panel)',border:'1px solid var(--dsw-alias-border-l1,#8884)'}
    return h('div',{role:'toolbar','aria-label':'文稿操作',style:{display:'flex',alignItems:'center',
      justifyContent:'space-between',borderBottom:'1px solid var(--dsw-alias-border-l1,#8884)',paddingBottom:7,position:'relative',
      fontSize:13,containerType:'inline-size',containerName:'writingbar'}},
      h('style',null,`
        .ka-writing-label{white-space:nowrap}
        @container writingbar (max-width: 480px){.ka-writing-label{display:none}}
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
        item('撤销 AI 修改','M9 5 3 11l6 6 M3 11h12a6 6 0 0 1 6 6v2',()=>m.history('undo'),locked||!s.canUndo),
        item('重做 AI 修改','M15 5l6 6-6 6 M21 11H9a6 6 0 0 0-6 6v2',()=>m.history('redo'),locked||!s.canRedo)),
      // SegmentedControl renders tabs. W02 and reread scenarios require pressed buttons.
      /\.md$/i.test(s.path)&&h('div',{role:'group','aria-label':'显示模式',style:{display:'flex'}},
        item('排版','M4 5h16M4 12h16M4 19h10',()=>m.set({source:false}),locked,'显示排版',undefined,!s.source),
        item('源码','M8 6l-6 6 6 6 M16 6l6 6-6 6 M14 4l-4 16',()=>m.set({source:true}),locked,'查看 Markdown 源码',undefined,!!s.source)),
      h('div',{style:{display:'flex'}},
        item('保存','M5 3h12l4 4v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2 M8 3v6h8V3 M7 21v-8h10v8',m.save,locked||!s.dirty||s.nativeConflict,'保存 (Ctrl / ⌘ + S)'),
        item('另存副本','M8 8h13v13H8z M16 5V3H3v13h2 M11 14.5h7 M14.5 11v7',
          event=>openPanel('copy',event.currentTarget),locked||s.saving,'另存并打开副本'),
        Menu?h(Menu,{open:panel==='menu',anchor:more,items:menuItems,portal:true,align:'end',autoFocus:true,
          onSelect:id=>openPanel(id),onClose:()=>setPanel(null),returnFocus:()=>trigger.current}):more),
      !Menu&&panel==='menu'&&h('div',{role:'menu','aria-label':menuLabel,style:overlay},
        actions.map(({id,label})=>h(Button,{key:id,type:'button',role:'menuitem',onClick:()=>openPanel(id)},label))),
      dialog())
  }
  function MarkdownBody({m,s,inputActions}) {
    const parent=useRef(null),api=useRef(null),tip=useRef(null),frame=useRef(0)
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
      const mounted=WritingMarkdown.mount(parent.current,m,place)
      api.current=mounted
      m.bind(mounted)
      return ()=>{cancelAnimationFrame(frame.current);m.bind(null);api.current=null;mounted.destroy()}
    },[m])
    useLayoutEffect(()=>{api.current.sync(s);place()},[s.text,s.source,s.busy,s.nativeInput,s.mark,s.selected])
    return h('div',{style:{flex:1,minHeight:0,position:'relative'},onScrollCapture:place},
      h('div',{ref:parent,style:{height:'100%'}}),
      s.selected&&h(QuoteAction,{anchor:tip,disabled:s.busy||s.composing,
        onClick:()=>api.current.quote(inputActions)}))
  }
  function DraftList({model,busy}) {
    const [paths,setPaths]=useState(null)
    useEffect(()=>{
      let active=true
      model.call('list').then(result=>{
        if(active) setPaths(result.paths)
      },()=>{if(active) setPaths(false)})
      return ()=>{active=false}
    },[model])
    if(paths===null) return h('p',{role:'status'},'正在查找文稿…')
    if(!paths) return h('p',{role:'alert'},'无法列出文稿，请检查工作区和读取权限。')
    if(!paths.length) return null
    return h('section',{className:'kw-drafts'},
      h('h3',null,'工作区文稿'),
      h('div',null,paths.map(path=>{
        const split=path.lastIndexOf('/')+1
        return h('button',{key:path,type:'button',title:path,disabled:busy,
          onClick:()=>void model.open('read',path)},
          h('span',null,path.slice(split)),split>0&&h('small',null,path.slice(0,split)))
      })))
  }
  function Body({sessionId,inputActions}) {
    const m=editor(sessionId)
    const s=useSyncExternalStore(m.subscribe,m.snapshot)
    const [initialPath,setInitialPath]=useState('')
    const markdown=/\.md$/i.test(s.path)
    const documentKey=JSON.stringify([sessionId,s.path,s.historyGeneration])
    const hand=useRef(null)
    useLayoutEffect(()=>{
      hand.current=s.path&&!markdown?WritingMarkdown.plainHistory(s.text):null
    },[documentKey])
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
    useEffect(()=>{void m.restore();return ()=>{void m.save()}},[m])
    const paper={width:'100%',boxSizing:'border-box',border:0,padding:'8px 4px',margin:0,fontFamily:'inherit',
      fontSize:16,lineHeight:'30px',letterSpacing:'normal',whiteSpace:'pre-wrap',overflowWrap:'anywhere',tabSize:4}
    const r=s.mark
    const edge=s.selected && (area.current?.selectionDirection==='backward'?s.selected.start:s.selected.end-1)
    return h('section',{className:'kw-pane','aria-label':'写作工作区'},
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
.kw-recovery span{flex:1 1 180px}
.kw-recovery button{border:1px solid var(--dsw-alias-border-l2);padding:4px 9px}
`),
      s.path&&h(Toolbar,{m,s}),
      s.path&&(s.recoveryConflict||s.nativeConflict)&&h('div',{
        className:'kw-recovery','aria-label':'草稿恢复',role:s.nativeConflict?'alert':'region'},
        h('span',null,s.nativeConflict?s.status:'发现本地草稿，正式文件保持不变。'),
        s.nativeConflict&&s.dirty&&h('button',{type:'button',disabled:s.busy,onClick:()=>void m.recoverStash(false)},'恢复草稿'),
        s.nativeConflict&&s.dirty&&h('button',{type:'button',disabled:s.busy,onClick:()=>void m.discardStash()},'丢弃'),
        !s.nativeConflict&&s.recoveryConflict&&h('select',{'aria-label':'选择暂存',style:{maxWidth:'100%',color:'inherit',background:'inherit'},
          value:s.recoveryConflict.key,onChange:e=>m.set({recoveryConflict:s.drafts.find(d=>d.key===e.target.value)})},
          s.drafts.map((d,i)=>h('option',{key:d.key,value:d.key},(i+1)+' · '+new Date(d.updatedAt).toLocaleString()+' · '+(Array.from(d.text.slice(0,36)).slice(0,16).join('')||'空稿')))),
        !s.nativeConflict&&s.recoveryConflict&&h('button',{type:'button',onClick:()=>m.recoverStash(true)},'另存暂存'),
        !s.nativeConflict&&s.recoveryConflict&&h('button',{type:'button',onClick:()=>m.recoverStash(false)},'恢复暂存'),
        !s.nativeConflict&&s.recoveryConflict&&h('button',{type:'button',onClick:()=>m.discardStash()},'丢弃'),
        s.nativeConflict&&h('button',{type:'button','aria-label':'另存当前稿',onClick:()=>void m.open('copy',s.path.replace(/(\.[^.]+)$/,'-副本$1'))},'另存当前稿')),
      markdown?h(MarkdownBody,{key:documentKey,m,s,inputActions}):s.path?h('div',{style:{flex:1,minHeight:0,position:'relative',overflow:'hidden'}},
        h('div',{ref:mirror,'aria-hidden':true,style:{...paper,position:'absolute',pointerEvents:'none',color:'transparent'}},
          r&&s.text.slice(0,r.start),r&&h('mark',{ref:mark,style:{background:'light-dark(rgba(232,175,30,.30),rgba(246,193,64,.24))',color:'transparent',borderRadius:3}},
            s.text.slice(r.start,r.end)||'\u200b'),r&&s.text.slice(r.end),
          s.selected&&s.text.slice(0,edge),
          s.selected&&h('span',{ref:selectionEdge},s.text.slice(edge,edge+1)),
          s.selected&&s.text.slice(edge+1)),
        h('textarea',{key:documentKey,ref:area,className:'ka-writing-paper','aria-label':'写作正文',value:s.text,readOnly:!!s.busy&&!s.nativeInput,onScroll:align,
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
            if(e.key==='Escape' && s.selected){e.stopPropagation();m.set({selected:false});return}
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
          placeholder:'从这里开始写…',style:{...paper,position:'relative',height:'100%',resize:'none',
            background:'transparent',color:'inherit',outline:'none'}}),
        s.selected&&h(QuoteAction,{anchor:bubble,disabled:s.busy||s.composing,
          onClick:()=>m.quote(area.current,inputActions)})):
        h('div',{className:'kw-start'},
          h(icon,{size:34}),h('h2',null,'开始写作'),
          h('p',null,'告诉 AI 你想写什么。'),
          h(DraftList,{key:sessionId,model:m,busy:s.busy}),
          h('label',null,'工作区路径',h(Input,{className:'kw-path',value:initialPath,onChange:e=>setInitialPath(e.target.value),placeholder:'例如 初稿.md','aria-label':'文稿路径','aria-invalid':!!s.error,'aria-describedby':s.error?'kw-error-'+sessionId:undefined})),
          s.error&&h('p',{id:'kw-error-'+sessionId,role:'alert',style:{color:'var(--dsw-alias-state-error-primary)',textAlign:'left',fontSize:13}},s.status),
          h('div',{className:'kw-actions'},
            h(Button,{type:'button',disabled:s.busy||!initialPath.trim(),onClick:()=>void m.open('read',initialPath.trim())},'打开文稿'),
            h(Button,{type:'button',...primary,disabled:s.busy||!initialPath.trim(),onClick:()=>void m.open('create',initialPath.trim())},'新建文稿'))),
      h('footer',{style:{...row,fontSize:12,color:'var(--dsw-alias-label-secondary,inherit)',justifyContent:'space-between'}},
        h('span',{id:s.path?'kw-error-'+sessionId:undefined,role:s.error&&s.path?'alert':'status',style:s.error?{color:'var(--dsw-alias-state-error-primary)'}:undefined},!s.path&&s.error?'':s.status,s.quoteError?' · '+s.quoteError:'',s.historyNotice&&!s.error?' · '+s.historyNotice:'',s.stashUnavailable?' · 本地暂存不可用':''),
        s.path&&h('span',null,Array.from(s.text.replace(/\s/g,'')).length+' 字')))
  }
  return {inject:['slots','sidebarRightTabs','sidebarRight'],apply(ctx) {
    const key='dsh-writing',kind='writing'
    const show=sid=>ctx.sidebarRight.openTabIn(sid,kind)

    ctx.effect(()=>ctx.sidebarRightTabs.register({id:key,kind,title:()=> '写作',keepMounted:true,
      guide:[{id:'writing',order:40,title:()=> '写作',description:()=> '打开写作编辑器，继续当前文稿',icon}]}))
    ctx.effect(()=>ctx.sidebarRight.registerCloseHandler(kind,sid=>{
      const previous=new Set(ctx.sidebarRight.tabsIn(sid).map(t=>t.id))
      void editors.get(sid)?.close(()=>{
        if(!ctx.sidebarRight.tabsIn(sid).some(t=>t.kind!==kind&&!previous.has(t.id)))return show(sid)
      })
    }))
    function slot(name,attrs,component) {
      ctx.effect(()=>ctx.slots.inject(name,()=>ctx.slots.register({name,...attrs},component)))
    }
    slot('sidebar.right.pane.tab',{key},Body)
    slot('sidebar.right.pane.tab.title',{key},({sessionId})=>{
      const m=editor(sessionId)
      const {path}=useSyncExternalStore(m.subscribe,m.snapshot)
      return h('span',{title:path},path.split(/[\\/]/).pop()||'写作')
    })
    function Entry({sessionId,useSessionStatus}) {
      useEffect(()=>{
        const m=editor(sessionId)
        void m.restore().then(ok=>{if(ok) show(sessionId)})
      },[sessionId])
      const running=useSessionStatus(status=>status.get(sessionId)?.running)
      const turnEpoch=useRef(null)
      useEffect(()=>{
        turnEpoch.current=running?editor(sessionId).epoch():null
        if(!running) void editors.get(sessionId)?.refresh()
      },[sessionId,running])
      // A resumed session can have a live tool call before status catches up.
      useEffect(()=>{
        const m=editor(sessionId)
        let stopped=false,timer
        async function poll() {
          try {
            const expected=turnEpoch.current??m.epoch()
            const {id,args}=await m.call('poll')
            if(id && !stopped && (await m.call('claim',{id})).claimed) {
              const result=stopped?{success:false,error:'当前会话已切换'}:await m.run(args,()=>{
                if(stopped)throw Error('当前会话已切换')
                return show(sessionId)
              },expected,async()=>{
                if(stopped)throw Error('当前会话已切换')
                for(const tab of ctx.sidebarRight.tabsIn(sessionId).filter(t=>t.kind===kind)) {
                  if(stopped)throw Error('当前会话已切换')
                  await ctx.sidebarRight.closeIn(sessionId,tab.id)
                }
                if(ctx.sidebarRight.tabsIn(sessionId).some(t=>t.kind===kind))throw Error('写作视图尚未关闭')
              })
              // Only advance for a switch made by this acknowledged operation.
              if((result.closed || ['create','copy','open'].includes(args.action) && result.path===args.path) && (result.success || result.displayFailed && result.saved) && turnEpoch.current===expected && m.epoch()===expected+1)
                turnEpoch.current=m.epoch()
              try {await m.call('ack',{id,result})}
              catch(e){m.set({status:'未能确认操作结果，请核对当前文稿',error:true});throw e}
            }
          } catch(e) {console.warn('[dsh-writing] 编辑器通信失败',e.name)} finally {
            const {busy,nativeInput}=m.snapshot()
            if(!stopped)timer=setTimeout(poll,busy&&!nativeInput?100:850)
          }
        }
        timer=setTimeout(poll,500)
        return ()=>{stopped=true;clearTimeout(timer)}
      },[sessionId])
      return null
    }
    slot('conversation.session.header.actions',{id:key},Entry)
    slot('conversation.hero.options',{id:key},Entry)
    slot('sidebar.right.tab.document.actions',{id:key},({sessionId,absolutePath})=>
      /\.(md|txt)$/i.test(absolutePath)?h('button',{type:'button','aria-label':'编辑',onClick:async()=>{
        const m=editor(sessionId)
        await m.run({action:'open',path:absolutePath},()=>show(sessionId))
      }},'编辑'):null)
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
