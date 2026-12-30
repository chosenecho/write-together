import assert from 'node:assert/strict'
import test from 'node:test'
import {decorateSubmissions} from './submission.mjs'

test('同一会话两窗口同文逆序接收，各自只上报发送时的稿件',()=>{
  const seen=[],targets=['甲','乙'],inputs=[]
  const windows=targets.map((_,i)=>{
    const face={beginSubmission(input){
      assert.equal(this,face)
      inputs[i]=input
      return Object.freeze({requestId:String(i)})
    }}
    decorateSubmissions(face,()=>targets[i],(id,target)=>seen.push([id,target]))
    return face
  })
  const source=Object.freeze({text:'继续修改',get attachments(){throw Error('private')}})
  for(const w of windows)w.beginSubmission(source)
  targets.reverse()
  inputs[1].onAccept();inputs[0].onAccept();inputs[0].onAccept()
  assert.deepEqual(seen,[['1','乙'],['0','甲']])
})

test('卸载不覆盖外层方法，观察器异常不影响原生发送和接收',()=>{
  const handle=Object.freeze({requestId:'one'}),calls=[],error=Error('native')
  const face={beginSubmission(input){calls.push(input);return handle}}
  const remove=decorateSubmissions(face,()=>1,()=>{throw Error('observer')})
  const input={onAccept(){throw error}}
  assert.equal(face.beginSubmission(input),handle)
  assert.throws(()=>calls[0].onAccept(),e=>e===error)
  const inside=face.beginSubmission,outer=face.beginSubmission=function(arg){return inside.call(this,arg)}
  remove();assert.equal(face.beginSubmission,outer)
  assert.equal(face.beginSubmission(input),handle);assert.equal(calls[1],input)
})

function wrap(face){
  const inner=face.beginSubmission
  face.beginSubmission=function(input){return inner.call(this,input)}
  return ()=>{face.beginSubmission=inner}
}

test('交错卸载十轮后恢复自有描述符或继承方法',async()=>{
  const native=()=>{},key='beginSubmission'
  for(const own of [true,false])for(const innerFirst of [true,false]){
    const face=own?Object.defineProperty({},key,{value:native,configurable:true}):Object.create({[key]:native})
    const before=Object.getOwnPropertyDescriptor(face,key)
    for(let i=0;i<10;i++){
      const stop=decorateSubmissions(face,()=>i,()=>{}),release=wrap(face)
      if(innerFirst){stop();release()}else{release();stop()}
      await Promise.resolve()
      assert.equal(face[key],native)
      assert.deepEqual(Object.getOwnPropertyDescriptor(face,key),before)
    }
  }
})

test('外层延迟退出后由原生调用或重挂清理，旧微任务不影响新的观察器',async()=>{
  const seen=[],inputs=[],handle=Object.freeze({requestId:'r'})
  function native(input){assert.equal(this,face);inputs.push(input);return handle}
  const face={beginSubmission:native},mount=()=>decorateSubmissions(face,()=>1,id=>seen.push(id))
  for(const timing of ['call','remount','immediate']){
    const stop=mount(),release=wrap(face),outer=face.beginSubmission
    stop()
    if(timing!=='immediate')await Promise.resolve()
    assert.equal(face.beginSubmission,outer)
    release()
    const unmount=timing==='call'?null:mount(),current=face.beginSubmission
    if(unmount){
      await Promise.resolve()
      assert.equal(face.beginSubmission,current)
    }
    let accepts=0
    const input={onAccept(){return ++accepts}}
    const sent=face.beginSubmission(input)
    assert.equal(sent,handle)
    assert.equal(inputs.length,1)
    const received=inputs.pop()
    if(!unmount)assert.equal(received,input)
    assert.equal(received.onAccept(),1)
    assert.equal(accepts,1)
    assert.deepEqual(seen.splice(0),unmount?['r']:[])
    unmount?.()
    assert.equal(face.beginSubmission,native)
  }
})
