// Observe only this window's public SessionFace. No queue scan or draft access.
const inactive=new WeakMap()
export function decorateSubmissions(face,freeze,report){
  const key='beginSubmission'
  inactive.get(face?.[key])?.(face)
  const under=face?.[key]
  if(typeof under!=='function')return
  const own=Object.getOwnPropertyDescriptor(face,key)
  let observer={freeze,report}
  function begin(input){
    if(!observer)restore()
    if(!observer||this!==face)return under.call(this,input)
    let target,handle,accepted=false
    try{target=observer.freeze()}catch{return under.call(this,input)}
    const wrapped=Object.create(input,{onAccept:{value:function(...args){
      try{return input.onAccept?.apply(this,args)}
      finally{
        if(!accepted){
          accepted=true
          try{if(handle?.requestId)observer?.report(handle.requestId,target)}catch{}
        }
      }
    }}})
    handle=under.call(this,wrapped)
    return handle
  }
  function restore(target=face){
    if(target!==face||observer)return false
    try{
      if(Object.getOwnPropertyDescriptor(face,key)?.value!==begin)return false
      if(own)Object.defineProperty(face,key,own)
      else delete face[key]
      return true
    }catch{return false}
  }
  try{Object.defineProperty(face,key,{configurable:true,enumerable:own?.enumerable??false,writable:true,value:begin})}
  catch{return}
  return ()=>{
    if(!observer)return
    observer=null
    // An outer wrapper can put this function back after our cleanup has run.
    inactive.set(begin,restore)
    if(!restore())queueMicrotask(restore)
  }
}
