import assert from 'node:assert/strict'
import {createClient} from '../../client.js'
import {Manuscripts} from '../../service.mjs'
import {fixture} from '../helpers/workspace.mjs'

export const drain=()=>new Promise(resolve=>setImmediate(resolve))

export function workspace(t){
  const {ctx,control}=fixture()
  const table=new Map()
  table.put=(key,value)=>table.set(key,structuredClone(value))
  const start=()=>{
    const service=new Manuscripts(ctx,table)
    t.after(()=>service.dispose())
    return service
  }
  const service=start()
  const rpc=(action,options={})=>service.request({sessionId:'s',owner:'test',id:crypto.randomUUID(),action,...options})
  const read=path=>control.files.get('/work/'+path)?.text
  return {service,start,rpc,read,fs:ctx.fs,...control}
}

// Each mounted function component has its own hook slots. Only the text controls
// need DOM refs. Layout, browser focus traversal and CodeMirror DOM are outside this fixture.
function renderer(){
  let hooks,index,queue,used
  const roots=new Map()
  function effect(setup,deps){
    const i=index++,old=hooks[i]
    if(old&&deps&&deps.every((v,j)=>v===old.deps[j]))return
    old?.cleanup?.()
    const slot=hooks[i]={deps}
    queue.push(()=>{slot.cleanup=setup()})
  }
  const react={
    createElement:(type,props,...children)=>({type,props:{...props,children}}),
    useRef(value){return hooks[index++]??={current:value}},
    useState(initial){
      const i=index++
      const slot=hooks[i]??={value:typeof initial==='function'?initial():initial}
      return [slot.value,v=>{slot.value=typeof v==='function'?v(slot.value):v}]
    },
    useSyncExternalStore(subscribe,snapshot){
      // Tests explicitly render after each event.
      effect(()=>subscribe(()=>{}),[subscribe])
      return snapshot()
    },
    useEffect:effect,useLayoutEffect:effect
  }
  const cleanup=slots=>slots.forEach(slot=>slot.cleanup?.())
  function render(root,type,props){
    if(!roots.has(root))roots.set(root,new Map())
    const components=roots.get(root)
    const nodes=[]
    used=new Set()
    queue=[]
    function walk(node,key){
      if(Array.isArray(node))return node.map((v,i)=>walk(v,key+'/'+i)).join('')
      if(node==null||typeof node==='boolean')return ''
      if(typeof node!=='object')return String(node)
      const {type,props:p}=node
      if(typeof type==='function'){
        const id=key+':'+type.name+':'+(p.key??'')
        used.add(id)
        if(!components.has(id))components.set(id,[])
        hooks=components.get(id)
        index=0
        return walk(type(p),id)
      }
      if((type==='textarea'||type==='input')&&p.ref){
        const el=p.ref.current??={focus(){},select(){},scrollTop:0,clientHeight:200,
          getClientRects:()=>[{}],setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end}}
        el.value=p.value
      }
      const text=walk(p.children,key+'/'+type)
      nodes.push({type,...p,text})
      return type==='style'?'':text
    }
    walk({type,props},'root')
    for(const [id,slots] of components)if(!used.has(id)){cleanup(slots);components.delete(id)}
    for(const run of queue)run()
    return nodes
  }
  return {react,render,dispose:()=>roots.forEach(components=>components.forEach(cleanup))}
}

const timerTests=new WeakSet()
export function panel(t,ws){
  // A test may mount several independent panels (for example a seeded property loop).
  if(!timerTests.has(t)){
    t.mock.timers.enable({apis:['setTimeout']})
    timerTests.add(t)
  }
  for(const [name,value] of Object.entries({
    ResizeObserver:class {observe(){} disconnect(){}},
    requestAnimationFrame:fn=>queueMicrotask(fn)
  })){
    const previous=Object.getOwnPropertyDescriptor(globalThis,name)
    globalThis[name]=value
    t.after(()=>{if(previous)Object.defineProperty(globalThis,name,previous);else delete globalThis[name]})
  }
  const slots=new Map(),tabs=[],calls=[],quotes=[],clipboard=[],storage=new Map(),listeners=new Set(),closeHandlers=[]
  let nextTab=0
  const document=Object.assign(new EventTarget(),{documentElement:{lang:'zh'}})
  const window=Object.assign(new EventTarget(),{document,navigator:{clipboard:{writeText:text=>clipboard.push(text)}},
    localStorage:{get length(){return storage.size},key:i=>[...storage.keys()][i],
      setItem:(k,v)=>storage.set(k,v),getItem:k=>storage.get(k)??null,removeItem:k=>storage.delete(k)}})
  window.sessionStorage=window.localStorage
  let active,words,mounted='s'
  const locale={
    register(name,dictionary){words=dictionary},
    bind:()=> (key,args)=>words[document.documentElement.lang][key].replace(/\{(\w+)\}/g,(_,k)=>args[k]),
    getSnapshot:()=>({active:document.documentElement.lang}),
    subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)}
  }
  const transport={
    async $mount(){return ()=>{}},
    writingTogether:{
      async request(body){
        const data=JSON.parse(body)
        calls.push(data)
        let result
        try{result=await ws.service.request(data)}
        catch(e){result={error:e.message,code:e.code}}
        await host.beforeReply?.(data,result)
        return {ok:true,value:JSON.stringify(result)}
      },
      watch:(body,signal)=>ws.service.watch(JSON.parse(body),signal)
    },
    $stream({open}){
      const ac=new AbortController()
      return {dispose:()=>ac.abort(),async *[Symbol.asyncIterator](){
        for await(const frame of open(ac.signal))yield {value:JSON.stringify(frame),accept(){}}
      }}
    }
  }
  const ctx={locale,remote:transport,inject:(deps,fn)=>{assert.deepEqual(deps,['remote:writingTogether']);return fn(ctx)},effect:fn=>fn(),on(){},
    sessions:{binding:sid=>sid==='s'&&host.session?{session:host.session}:undefined},
    slots:{inject:(_,fn)=>fn(),register:({name},fn)=>slots.set(name,fn)},
    sidebarRightTabs:{register(){}},sidebarRight:{
      mounted:{getSnapshot:()=>mounted},
      registerCloseHandler(kind,handler){closeHandlers.push({kind,handler})},tabsIn:()=>tabs,active:()=>active,isExpanded:()=>true,
      focus(id){active=tabs.find(tab=>tab.id===id)},
      openTabIn(sid,kind,nav){host.add(nav.params.writing)}
    }}
  const rendererHost=renderer()
  const {react}=rendererHost
  t.after(rendererHost.dispose)
  function Modal({children,footer,title}){return react.createElement('dialog',{title},children,footer)}
  function Menu({anchor,open,items,onSelect}){
    return [anchor,open&&items.map(({id,label})=>react.createElement('button',{role:'menuitem',onClick:()=>onSelect(id)},label))]
  }
  const host={slots,calls,quotes,clipboard,tabs,closeHandlers,session:undefined,get active(){return active},
    activate(tab){ctx.sidebarRight.focus(tab.id)},
    closeTab(tab){
      const index=tabs.indexOf(tab)
      if(index<0)return
      // The host runs close handlers synchronously before committing removal; a
      // thrown handler preserves the tab. Render once after removal so the mounted
      // view reports itself hidden before the handler's save settles.
      for(const item of closeHandlers)if(item.kind===tab.kind)item.handler('s',tab)
      if(tabs[index]!==tab)return
      tab.visible=false
      tab.renderView?.()
      tabs.splice(index,1)
      if(active===tab)active=tabs[index]??tabs[index-1]??undefined
    },
    showSession(sid){mounted=sid},
    language(lang){
      assert.ok(listeners.size)
      document.documentElement.lang=lang
      for(const notify of listeners)notify()
    },
    add(id){
      const number=nextTab++
      const tab={kind:'writing',id:String(number),contentId:String(number),visible:true,navigation:{params:{writing:id}}}
      tab.actions={close:()=>tabs.splice(tabs.indexOf(tab),1)}
      tabs.push(tab)
      active=tab
      return tab
    },
    mountSlot(name,props){
      assert.ok(slots.has(name),name)
      return rendererHost.render('slot:'+name,slots.get(name),props)
    },
    dispose(){rendererHost.dispose()},
    unmountSlot(name){
      assert.ok(slots.has(name),name)
      return rendererHost.render('slot:'+name,()=>null,{})
    },
    mount(tab){
      const props={sessionId:'s',useTabInfo:()=>({tab}),inputActions:{insertQuote(text,summary){
        quotes.push({text,summary});return true
      }}}
      const render=()=>rendererHost.render(tab,slots.get('sidebar.right.pane.tab'),props)
      const title=()=>rendererHost.render(tab.id,slots.get('sidebar.right.pane.tab.title'),props)
        .find(node=>node['data-content']===tab.contentId)
      const find=predicate=>{
        const matches=render().filter(predicate)
        assert.equal(matches.length,1,String(predicate)+' '+matches.map(n=>n.text))
        return matches[0]
      }
      const button=label=>find(n=>n.type==='button'&&(n['aria-label']??n.text)===label)
      const body=()=>find(n=>n.type==='textarea')
      const view={render,find,button,body,tab,title,
        click(label){
          const node=button(label)
          assert.ok(!node.disabled,label)
          // A pointer gesture reaches the React capture handlers before the click.
          render().find(n=>n.onInputCapture)?.onPointerDownCapture?.({})
          return node.onClick()
        },
        type(value){
          const page=render().find(n=>n.onInputCapture&&n.onKeyDownCapture)
          const node=body(),target=node.ref.current
          assert.equal(node.readOnly,false)
          target.value=value
          target.setSelectionRange(value.length,value.length)
          // Typing fires the input capture handler on the page before its change handler.
          page?.onInputCapture?.({target})
          node.onChange({target})
        },
        select(start,end){
          const node=body(),target=node.ref.current
          target.setSelectionRange(start,end)
          node.onSelect({target})
        }}
      tab.renderView=render
      return view
    }}
  createClient(name=>name==='react'?react:{Menu,Modal},undefined,window,{}).apply(ctx)
  return host
}
