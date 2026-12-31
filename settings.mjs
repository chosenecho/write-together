// The setting uses only the host's official settings contract.
export const SETTINGS_NS='ka-writing'
export const TIERS=['light','medium','heavy']
export const isTier=value=>TIERS.includes(value)

// Alpha reports a stale revision only as settings/conflict.
export const isConflict=error=>error?.code==='settings/conflict'

// A missing config field keeps the schema default (light). Malformed values
// or revisions are rejected instead of being shown as a selected tier.
export function settingsView(view){
  if(!view||typeof view!=='object')return null
  const value=view.value
  if(value!=null&&(typeof value!=='object'||Array.isArray(value)))return null
  const tier=value?.polishTier??'light'
  if(!isTier(tier)||!Number.isInteger(view.revision)||view.revision<0)return null
  return {tier,revision:view.revision,writable:true}
}

// Own the read/save sequence. A late reply must not overwrite a newer confirmed value.
export function settingsController(remote){
  let current=null,read=0,saveSeq=0,disposed=false,busy=false
  // A ticket is valid only until a newer operation or dispose supersedes it.
  const live=ticket=>!disposed&&ticket===read
  const readError=(reason)=>{current=null;return {state:'read-error',tier:null,writable:false,revision:null,reason,read,save:saveSeq}}
  async function refresh(){
    // A read never steals the slot of an operation already in flight, and a
    // disposed controller never sends another request.
    if(disposed||busy)return {stale:true}
    const ticket=++read
    let reply
    try{reply=await remote.describe()}catch{reply=null}
    if(!live(ticket)||busy)return {stale:true}
    if(!reply?.ok)return readError('unavailable')
    const result=reply.value
    if(!result||typeof result!=='object'||!Array.isArray(result.namespaces))return readError('invalid')
    const row=result.namespaces.find(n=>n?.ns===SETTINGS_NS)
    if(!row)return readError('unavailable')
    const view=settingsView(row)
    if(!view)return readError('invalid')
    current=result.writable===false?{...view,writable:false}:view
    return {state:'ready',...current,read:ticket,save:saveSeq}
  }
  async function save(tier,revision){
    if(disposed||busy||!isTier(tier)||!current?.writable||current.revision!==revision)return {stale:true}
    // A read issued before this write must not publish its older view after
    // the write completes; the write advances the read epoch immediately.
    read++
    const ticket=++saveSeq
    busy=true
    let reply,error
    try{
      const response=await remote.update(SETTINGS_NS,{polishTier:tier},revision)
      if(!response?.ok)error=response?.error??Error('settings update failed')
      else {
        reply=settingsView(response.value)
        if(!reply)error=Error('invalid settings response')
      }
    }catch(e){error=e}
    if(disposed||ticket!==saveSeq)return {stale:true}
    busy=false
    if(!error){current=reply;return {state:'ready',...reply}}
    return {state:'save-error',...current,error,conflict:isConflict(error)}
  }
  return {
    refresh,save,
    dispose(){disposed=true;read++;saveSeq++},
    get state(){return !disposed&&current?{state:'ready',...current}:null},
    isLive:()=>!disposed,
  }
}
