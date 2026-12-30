// Observe only this window's public SessionFace. No queue scan or draft access.
export function decorateSubmissions(face,freeze,report){
  const key='beginSubmission',under=face?.[key]
  if(typeof under!=='function')return
  const own=Object.getOwnPropertyDescriptor(face,key)
  let observer={freeze,report}
  function begin(input){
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
  try{Object.defineProperty(face,key,{configurable:true,enumerable:own?.enumerable??false,writable:true,value:begin})}
  catch{return}
  return ()=>{
    observer=null
    // An outer layer can continue calling this function after unmount.
    if(face[key]!==begin)return
    if(own)Object.defineProperty(face,key,own)
    else delete face[key]
  }
}
