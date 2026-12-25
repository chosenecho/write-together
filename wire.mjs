import {createTypertRemoteInfo} from '@deepseek-ai/dsh-typert-protocol/remote-info'
import {z} from 'zod'

const codec={mode:'strict',typeSymbol:'string',create:()=>z.string(),jsonSchema:{type:'string'}}
const base={service:'writingTogether',invocation:{kind:'direct'},description:'Session manuscript',
  parameters:[{name:'body',source:'json',codec,strictCodec:codec}],result:codec,
  sourceLocation:{file:'index.mjs',line:1,column:1}}
export const remote=createTypertRemoteInfo({package:'dsh-writing-together',methods:{
  'writingTogether/request':base,
  'writingTogether/watch':{...base,mode:'stream',cancellation:{parameter:'signal'}}
}},z)
export const TYPERT={package:'dsh-writing-together',face:'host',schemas:[],get invocations(){return remote.descriptors},model:{services:[],events:[],objects:[]}}
