// Test-only entry bundled into an isolated profile, never into the production package.
import {connect,replica} from '../../replica.mjs'
import {remote} from '../../wire.mjs'
window.__ModuleLoader__.load({id:WRITING_PROBE_PACKAGE,factory(require){
  const {createElement:h,useEffect,useState}=require('react')
  return {inject:['slots','sidebarRightTabs','sidebarRight','remote'],apply(ctx){
    const ready=connect(ctx,remote), owner=crypto.randomUUID(), side=ctx.sidebarRight
    const evidence=window.writingProbe={closed:[],double:[],phases:[],queued:false}
    const slot=(name,attrs,component)=>ctx.effect(()=>ctx.slots.inject(name,()=>ctx.slots.register({name,...attrs},component)))
    async function call(sessionId,action,path){
      const api=await ready
      const r=await api.writingTogether.request(JSON.stringify({sessionId,owner,action,path}))
      if(!r.ok)throw Error('rpc')
      const data=JSON.parse(r.value??r.data??r.result)
      if(data.error)throw Error(data.error)
      return data
    }
    const button=(label,onClick)=>h('button',{key:label,onClick},label)
    const kind='writing',key='dsh-writing'
    ctx.effect(()=>ctx.sidebarRightTabs.register({id:key,kind,multiple:true,keepMounted:true,title:()=> 'Probe'}))
    ctx.effect(()=>side.registerCloseHandler(kind,(sid,tab)=>evidence.closed.push(tab.id)))
    slot('conversation.input.left',{id:key},props=>{
      const {sessionId,inputActions,useInput,useSession}=props
      evidence.props=Object.keys(props)
      const pending=useSession?.(s=>s?.pendingSubmissions)
      const queue=useInput(s=>s.queue)
      const draft=useInput(s=>s.draft)
      evidence.echo??=[]
      for(const p of pending??[])if(!evidence.echo.includes(p.requestId))evidence.echo.push(p.requestId)
      if(queue?.length)evidence.admitted=JSON.parse(JSON.stringify(queue))
      if(draft)evidence.draft=draft
      const phase=useInput(s=>s.phase), queued=useInput(s=>s.queue?.length??0)
      if(evidence.phases.at(-1)!==phase)evidence.phases.push(phase)
      if(queued)evidence.queued=true
      evidence.actions=Object.keys(inputActions??{})
      return button('Probe',()=>side.openTabIn(sessionId,kind))
    })
    const binding=(sid,tab)=>'probe:'+sid+':'+tab.contentId
    slot('sidebar.right.pane.tab.title',{key},({useTabInfo})=>{
      const {tab}=useTabInfo()
      return h('span',{'data-probe-title':tab.id,onDoubleClick:()=>evidence.double.push(tab.id)},'Draft '+tab.id)
    })
    slot('sidebar.right.pane.tab',{key},({useTabInfo,sessionId:sid,inputActions})=>{
      const {tab,panel}=useTabInfo(), id=binding(sid,tab)
      const [path,setPath]=useState(()=>sessionStorage[id]||tab.navigation.params?.path||'')
      const [query,setQuery]=useState('')
      const [list,setList]=useState([]), [body,setBody]=useState(''),[pick,setPick]=useState(!path)
      useEffect(()=>{call(sid,'list').then(x=>setList(x.paths))},[sid])
      const [model,setModel]=useState(null)
      useEffect(()=>{
        if(!path)return
        sessionStorage[id]=path
        let closed=false,stop,detach
        call(sid,'openDocument',path).then(({documentId})=>{
          if(closed)return
          const m=replica(sid,ready,window,documentId)
          setModel({m,documentId})
          detach=m.subscribe(()=>setBody(m.snapshot().text))
          stop=m.watch()
        })
        return ()=>{closed=true;stop?.();detach?.()}
      },[path,id])
      function choose(p){
        const other=side.tabsIn(sid).find(t=>t.kind===kind&&sessionStorage[binding(sid,t)]===p)
        setPick(false)
        if(other){if(!path)tab.actions.close();side.focus(other.id)}
        else if(path)tab.actions.openTab(kind,{params:{path:p}})
        else setPath(p)
      }
      return h('section',{'data-probe':tab.id,'data-pane':panel.id,'data-content':tab.contentId,'data-file':path,'data-document':model?.documentId},
        pick?[path&&button('Back',()=>setPick(false)),h('input',{key:'search','aria-label':'Filter',value:query,onChange:e=>setQuery(e.target.value)}),...list.filter(p=>p.includes(query)).map(p=>button(p,()=>choose(p)))]:[
          h('p',{key:'body'},body),button('Edit',()=>model.m.manual(body+'!')),button('Pick',()=>setPick(true)),button('Split',()=>side.openTabIn(sid,kind,{preferNewPane:true})),
          button('Close',()=>tab.actions.close()),button('Quote',()=>inputActions.insertQuote('SOURCE '+path+' '+body)),
          button('Move',async()=>{evidence.move=await call(sid,'probeMove')})])
    })
  }}
}})
