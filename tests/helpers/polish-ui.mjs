// Component test host: the real settings page/controller with only React,
// primitive elements, and the outer slot/event services supplied here.
import assert from 'node:assert/strict'
import {createClient} from '../../client.js'
import {dictionary} from '../../ui.mjs'

export async function renderPolishPage(t,{lang='zh',describe,update}={}){
  let hookIndex=0,hookPath=[]
  const h={event:null,error:null,released:0,hooks:new Map(),focus:[],reads:0,writes:[],radios:[],nodes:[]}
  Object.defineProperty(h,'language',{get:()=>lang})
  Object.defineProperty(h,'document',{value:{activeElement:null}})
  globalThis.document=h.document
  const locale={register(){return()=>{}},getSnapshot:()=>({active:lang,revision:0}),subscribe:()=>()=>{},bind:()=>key=>dictionary[lang][key]}
  const remote={settings:{describe:()=>describe(h),update:(...args)=>update(h,...args)},$on:(ns,listener)=>{h.event={ns,listener};return()=>{h.event=null;h.released++}}}
  const key=()=>hookPath.join('/')
  const slotsFor=()=>{const k=key();let slots=h.hooks.get(k);if(!slots){slots=[];h.hooks.set(k,slots)}return slots}
  const react={
    createElement:(type,props,...children)=>({type,props:{...props,children}}),
    useRef(value){const slots=slotsFor();const slot=slots[hookIndex++]??={current:value};return slot},
    useState(value){const slots=slotsFor();const slot=slots[hookIndex++]??={value:typeof value==='function'?value():value};const current=slot.value;return [current,next=>{slot.value=typeof next==='function'?next(current):next;h.scheduled=true}]},
    useEffect(setup,deps){const slots=slotsFor();const old=slots[hookIndex++];if(old?.deps&&deps?.length===old.deps.length&&deps.every((v,j)=>v===old.deps[j]))return;const slot={deps};slots[hookIndex-1]=slot;(h.effects??=[]).push(()=>{slot.cleanup=setup()})},
    useLayoutEffect:()=>{},useSyncExternalStore:()=>{},
  }
  const ctx={effect(fn){return fn()},on(){},slots:{inject:(name,fn)=>name==='plugins.bundle.config'?fn():undefined,register(meta,component){if(meta.name==='plugins.bundle.config'){h.meta=meta;h.page=component}return()=>{h.released++}}},sidebarRightTabs:{register(){return()=>{}}},sidebarRight:{registerCloseHandler(){return()=>{}}},remote,locale}
  const client=createClient(n=>n==='react'?react:n==='@deepseek-ai/dsh-client-ui-primitives/client'?{Button:'button'}:assert.fail(n),undefined,{addEventListener(){},removeEventListener(){}},undefined)
  client.apply(ctx)
  function render(){
    h.radios=[];h.nodes=[];h.retryFn=undefined;h.focus=[];h.effects=[];hookIndex=0;hookPath=['page']
    let retryFn
    const create=(type,props={})=>{
      const el={type,props,children:[]}
      if(props.ref)props.ref.current=el
      if(type==='button')Object.assign(el,{get disabled(){return !!props.disabled},tier:props['data-tier'],focus(){h.focus.push(el.tier??props.role);h.document.activeElement=el},getAttribute:k=>props[k]===undefined?null:String(props[k]),dispatch(value,mod={}){return props.onKeyDown?.({key:value,altKey:false,ctrlKey:false,metaKey:false,nativeEvent:{isComposing:false},preventDefault(){},...mod,currentTarget:el})}})
      if(props.role==='radio')h.radios.push(el)
      if(type==='button'&&!props.role&&typeof props.onClick==='function')retryFn=props.onClick
      h.nodes.push(el)
      return el
    }
    function walk(node){
      if(Array.isArray(node))return node.map(walk).flat(Infinity)
      if(node==null||typeof node==='boolean')return []
      if(typeof node==='string')return [node]
      const {type,props={}}=node
      if(type==='style')return []
      if(typeof type==='function'){
        hookPath.push(type.name+(props.key??''))
        const out=type(props);hookPath.pop();return walk(out)
      }
      const el=create(type,props)
      if(props.role==='radiogroup'){
        el.contains=node=>node?.group===h
        el.querySelector=selector=>{const tier=/\[data-tier="([^"]+)"\]/.exec(selector)?.[1];return h.radios.find(n=>n.tier===tier)??null}
      }
      if(props.role==='radio')el.group=h
      el.children=walk(props.children??[])
      return [el]
    }
    h.root=walk(h.page({}))[0];assert.equal(h.root.type,'section');h.section=h.root
    h.alert=h.nodes.find(el=>el.props.role==='alert')
    h.notice=h.nodes.find(el=>el.props['data-polish-notice'])?.children.join('')??''
    h.state=h.root.props['data-polish-state'];h.tier=h.radios.filter(el=>el.props['aria-checked']===true).map(el=>el.tier)
    h.statusText=h.nodes.filter(el=>el.props.role==='status'&&!el.props.hidden&&el.type!=='button').map(el=>el.children.filter(x=>typeof x==='string').join('')).join(' ')
    for(const run of h.effects.splice(0))run();h.retry=()=>retryFn?.()
    return h
  }
  h.flush=async()=>{for(let i=0;i<24&&!h.destroyed;i++){if(h.scheduled){h.scheduled=false;render()}await Promise.resolve()}return h}
  h.cleanup=()=>{h.destroyed=true;h.scheduled=false;for(const slots of h.hooks.values())for(const slot of slots)slot?.cleanup?.();assert.equal(h.event,null,'event released')}
  h.scheduled=true
  await h.flush()
  t?.after(()=>h.cleanup())
  return h
}
