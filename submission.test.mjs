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
