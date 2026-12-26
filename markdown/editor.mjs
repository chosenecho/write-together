import {EditorView,Decoration,WidgetType,keymap,placeholder} from '@codemirror/view'
import {Compartment,EditorState,StateField,StateEffect,Transaction} from '@codemirror/state'
import {history,historyKeymap,defaultKeymap,undo,redo,isolateHistory} from '@codemirror/commands'
import {parser,GFM} from '@lezer/markdown'
import {layout,visibleText,replacement} from './layout.mjs'
import {changedRanges,mapSelection} from '../editor.mjs'

class Glyph extends WidgetType {
  constructor(label){super();this.label=label}
  eq(other){return this.label===other.label}
  toDOM(){const span=document.createElement('span');span.textContent=this.label;span.className='wm-glyph';return span}
  ignoreEvent(){return false}
}
const mode=StateEffect.define(),flash=StateEffect.define()
const formatting=StateField.define({
  create(state){return format(state.doc,false)},
  update(prev,tr){
    const source=tr.effects.find(e=>e.is(mode))?.value??prev.source
    return tr.docChanged||source!==prev.source?format(tr.newDoc,source):prev
  },
  provide:field=>[EditorView.decorations.from(field,x=>x.decorations),
    EditorView.atomicRanges.of(view=>view.state.field(field).atoms)]
})
export function format(doc,source) {
  const text=doc.toString()
  const parsed=source?{hidden:[],marks:[],lines:[],pairs:[]}:layout(text)
  // Empty image alt text has no styled range. Hide the entire syntax only
  // for parser-confirmed images, preserving fenced and inline code examples.
  if(!source && text.includes('![]')){
    parser.configure(GFM).parse(text).iterate({enter({name,from,to}){
      if(name==='Image' && text.startsWith('![]',from))parsed.hidden.push({from,to,label:''})
    }})
    parsed.hidden.sort((a,b)=>a.from-b.from)
  }
  const atoms=parsed.hidden.map(({from,to,label})=>
    Decoration.replace(label?{widget:new Glyph(label)}:{}).range(from,to))
  const all=[...atoms]
  for(const {from,to,style} of parsed.marks) all.push(Decoration.mark({class:'wm-'+style}).range(from,to))
  for(const {pos,style} of parsed.lines) all.push(Decoration.line({class:'wm-'+style}).range(pos))
  return {source,parsed,text,atoms:Decoration.set(atoms,true),decorations:Decoration.set(all,true)}
}
const highlighted=StateField.define({
  create:()=>Decoration.none,
  update(prev,tr){
    const effect=tr.effects.find(e=>e.is(flash))
    if(!effect) return tr.docChanged?Decoration.none:prev
    const r=effect.value
    return r && r.end>r.start?Decoration.set([Decoration.mark({class:'wm-hit'}).range(r.start,r.end)]):Decoration.none
  },
  provide:f=>EditorView.decorations.from(f)
})
const theme=EditorView.theme({
  '&':{height:'100%',fontSize:'16px',color:'var(--dsw-alias-label-primary,inherit)'},
  '&.cm-focused':{outline:'none'},
  '.cm-scroller':{fontFamily:'inherit',lineHeight:'1.9',overflow:'auto',overscrollBehavior:'contain'},
  '.cm-content':{padding:'10px 0 48px',caretColor:'currentColor'},
  '.cm-line':{padding:'0 7px',overflowWrap:'anywhere'},
  '.cm-content ::selection, .cm-content::selection':{background:'var(--dsw-alias-bg-document-selection, Highlight)'},
  '.wm-h1,.wm-h2,.wm-h3,.wm-h4,.wm-h5,.wm-h6':{fontWeight:680,lineHeight:'1.5',letterSpacing:'-.015em',paddingTop:'.3em'},
  '.wm-h1':{fontSize:'1.68em'},'.wm-h2':{fontSize:'1.38em'},'.wm-h3':{fontSize:'1.17em'},
  '.wm-strong,.wm-head':{fontWeight:'bold'},'.wm-em':{fontStyle:'italic'},'.wm-strike':{textDecoration:'line-through'},
  '.wm-link':{color:'var(--dsw-alias-state-business-primary,LinkText)',textDecoration:'underline'},
  '.wm-quote':{borderLeft:'3px solid var(--dsw-alias-label-tertiary,#999)',marginLeft:'7px',paddingLeft:'14px',color:'var(--dsw-alias-label-secondary)'},
  '.wm-glyph,.wm-language':{color:'var(--dsw-alias-label-secondary)'},'.wm-language':{fontSize:12},
  '.wm-list':{paddingLeft:'1.15em'},
  '.wm-code,.wm-inline,.wm-head,.wm-cell':{backgroundColor:'var(--dsw-alias-interactive-bg-hover,#8882)'},
  '.wm-code,.wm-inline':{fontFamily:'ui-monospace,monospace',fontSize:'.92em'},
  '.wm-inline':{borderRadius:'4px'},'.wm-code':{paddingLeft:'14px'},
  '.wm-hit':{backgroundColor:'light-dark(rgba(232,175,30,.30),rgba(246,193,64,.24))'}
})
function selected(state) {
  const {from,to}=state.selection.main,{text,parsed}=state.field(formatting)
  return visibleText(text,from,to,parsed)
}

// Browser undo is reset when React assigns a new textarea value. Keep the
// same mapped history as Markdown, without mounting a second EditorView.
const externalChange=[Transaction.addToHistory.of(false),isolateHistory.of('full')]
export const manualKeys=[
  {key:'Mod-z',run:undo,preventDefault:true},
  {key:'Mod-Shift-z',run:redo,preventDefault:true}
]
export function plainHistory(text) {
  let state=EditorState.create({doc:text,extensions:[history()]})
  return {
    sync(next){
      if(next===text)return
      state=state.update({changes:changedRanges(text,next),annotations:externalChange}).state
      text=next
    },
    input(el){
      if(text===el.value)return
      const changes=changedRanges(text,el.value)
      const anchor=el.selectionEnd??el.value.length
      const before=changes.at(-1).to
      if(state.selection.main.head!==before)state=state.update({selection:{anchor:before}}).state
      state=state.update({changes,selection:{anchor},userEvent:'input.type'}).state
      text=el.value
    },
    step(shift){
      const {run}=manualKeys[shift?1:0]
      if(!run({state,dispatch(tr){state=tr.state}}))return
      text=state.doc.toString()
      return {text,caret:state.selection.main.head}
    }
  }
}

// CodeMirror schedules scrolling. Confirm geometry on a subsequent poll.
export function revealPosition(view,pos){
  const line=view.coordsAtPos(pos)
  const viewport=view.scrollDOM.getBoundingClientRect()
  if(line && line.top>=viewport.top-1 && line.bottom<=viewport.bottom+1)return true
  view.dispatch({effects:EditorView.scrollIntoView(pos,{y:'center'})})
  return false
}

export function mount(parent,m,onSelection,labels={body:'写作正文',start:'从这里开始写…'}) {
  const language=new Compartment()
  const strings=({body,start})=>[placeholder(start),EditorView.contentAttributes.of({'aria-label':body,spellcheck:'false'})]
  let external=false,lastMark=null
  const lock=new Compartment()
  const view=new EditorView({parent,doc:m.snapshot().text,extensions:[
    lock.of(EditorState.readOnly.of(false)),theme,formatting,highlighted,EditorView.lineWrapping,history(),language.of(strings(labels)),
    EditorView.clipboardOutputFilter.of((raw,state)=>state.selection.main.empty?raw:selected(state)),
    EditorState.transactionFilter.of(tr=>{
      if(tr.docChanged && !external && tr.startState.readOnly)return []
      if(!tr.docChanged || !tr.isUserEvent('input') && !tr.isUserEvent('delete') || tr.isUserEvent('input.type.compose')) return tr
      const {text,parsed}=tr.startState.field(formatting)
      if(!parsed.pairs.length) return tr
      let adjusted,count=0
      tr.changes.iterChanges((from,to,_,__,insert)=>{
        count++
        if(from===to || !tr.startState.selection.main.empty && from!==tr.startState.selection.main.from) return
        const value=insert.toString(),r=replacement(text,parsed,from,to,value)
        if(r.start!==from||r.end!==to||r.value!==value)
          adjusted={changes:{from:r.start,to:r.end,insert:r.value},selection:{anchor:r.start+r.value.length},userEvent:'input'}
      })
      return count===1 && adjusted || tr
    }),
    keymap.of([{key:'Mod-s',run(){void m.save();return true}},
      ...manualKeys,...historyKeymap,...defaultKeymap]),
    EditorView.domEventHandlers({
      beforeinput(e,v){if(v.state.readOnly){e.preventDefault();return true}},
      compositionstart(e,v){if(!v.state.readOnly)m.set({composing:true})},
      compositionend(){setTimeout(()=>{m.set({composing:false});void m.save()},0)},
      keydown(e){if(e.key==='Escape')m.set({selected:false})}
    }),
    EditorView.updateListener.of(u=>{
      if(external) return
      if(u.docChanged) m.manual(u.state.doc.toString())
      if(u.selectionSet||u.docChanged){
        const {from,to}=u.state.selection.main
        m.select(from,to)
      }
      if(u.selectionSet||u.viewportChanged||u.geometryChanged) onSelection()
    })
  ]})
  const visible=()=>view.dom.clientHeight>0 && view.dom.checkVisibility?.({visibilityProperty:true})!==false
  const current=()=>view.state.field(formatting)
  const api={
    visible,
    paragraphs(){
      if(!visible()) return
      const top=view.scrollDOM.getBoundingClientRect().top-view.documentTop
      const start=view.lineBlockAtHeight(Math.max(0,top)).from
      const end=view.lineBlockAtHeight(Math.min(view.contentHeight,top+view.scrollDOM.clientHeight)).to
      const rows=[...current().text.matchAll(/[^\n]+/gu)].filter(x=>x[0].trim())
      const first=rows.findIndex(x=>x.index+x[0].length>=start),last=rows.findLastIndex(x=>x.index<=end)
      return first>=0&&last>=first?[first+1,last+1]:[]
    },
    reveal(state){
      if(!visible()||current().text!==state.text) return false
      return !state.mark || (lastMark===state.mark && revealPosition(view,state.mark.start))
    },
    labels(next){view.dispatch({effects:language.reconfigure(strings(next))})},
    selectedText(){return selected(view.state)},
    quote(actions){
      const {from,to}=view.state.selection.main
      m.quote({selectionStart:from,selectionEnd:to,plain:selected(view.state)},actions)
    },
    position(){
      const {head,anchor,empty}=view.state.selection.main
      const r=view.coordsAtPos(head,head<anchor?1:-1)
      if(empty||!r) return
      return {x:r.left,y:(r.top+r.bottom)/2,back:head<anchor}
    },
    sync(s){
      const {source,text}=current()
      const effects=[]
      if(!!s.source!==source) effects.push(mode.of(!!s.source))
      if(lastMark!==s.mark) effects.push(flash.of(s.mark))
      lastMark=s.mark
      const changed=text!==s.text
      // Keep the focused DOM node editable to the browser while rejecting
      // document changes in CodeMirror, so a short commit need not blur it.
      const locked=!!s.busy && !s.nativeInput
      if(locked!==view.state.readOnly)effects.push(lock.reconfigure(EditorState.readOnly.of(locked)))
      if(!changed && !effects.length) return
      external=true
      try {
        // Limit external writes to the changed span so other selections and undo entries map through.
        let changes,selection
        if(changed) {
          changes=changedRanges(text,s.text)
          const current=view.state.selection.main
          const range=mapSelection(text,s.text,current.from,current.to)
          if(range)selection=current.anchor>current.head?
            {anchor:range.end,head:range.start}:{anchor:range.start,head:range.end}
        }
        view.dispatch({effects,changes,selection,
          annotations:changed?externalChange:Transaction.addToHistory.of(false)})
      } finally {external=false}
    },
    destroy(){view.destroy()}
  }
  return api
}
