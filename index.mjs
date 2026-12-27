import {Service} from '@deepseek-ai/cordis'
import {TypertRemoteService,Remote,principalOf} from '@deepseek-ai/dsh-typert-protocol'
import {defineDomain} from '@deepseek-ai/dsh-storage-domain'
import {dshCachePath} from '@deepseek-ai/dsh-home-paths'
import {z} from 'zod'
import {Manuscripts} from './service.mjs'
import {apply,inject} from './tools.mjs'

export default class Writing extends TypertRemoteService {
  static inject=inject
  constructor(ctx){
    super(ctx,'writingTogether')
    // Apply the two standard Remote decorators without a TypeScript build.
    for(const name of ['request','watch']){
      Remote(name==='watch'?{mode:'stream'}:name)(this[name],{name,kind:'method',addInitializer:f=>f.call(this)})
    }
  }
  async [Service.init](){
    const domain=await this.ctx.storageDomain.open(defineDomain({
      name:'dsh_writing',version:1,tables:{sessions:{valueSchema:z.object({
        root:z.string(),anchor:z.string().optional(),pendingRoot:z.string().optional(),path:z.string(),version:z.string(),draft:z.string().optional(),
        filePath:z.string().optional(),targetKey:z.string().optional(),bom:z.string().optional(),eol:z.string().optional(),
        revision:z.string(),pending:z.string().optional(),hidden:z.boolean(),
        fresh:z.boolean().optional(),automatic:z.boolean().optional(),pristine:z.boolean().optional(),
        previous:z.string().optional(),operation:z.string().optional(),
        intentId:z.string().optional(),intentHash:z.string().optional()
      })}}
    }))
    this.books=new Manuscripts(this.ctx,domain.table('sessions'),dshCachePath('dsh-writing','history'))
    this.ctx.effect(()=>async()=>{await this.books.dispose();await domain.close()})
    apply(this.ctx,this.books)
  }
  authorize(body){
    // Opaque JSON arguments cannot delegate a workspace capability to guests.
    if(principalOf(this.ctx.invocation))throw Error('无权访问工作区')
    if(body.length>6500000)throw Error('请求过大')
    const a=JSON.parse(body)
    if(!a || typeof a.owner!=='string'||!a.owner)throw Error('缺少窗口标识')
    return a
  }
  async request(body){
    try{return JSON.stringify(await this.books.request(this.authorize(body)))}
    catch(e){return JSON.stringify({error:e.message,code:e.code})}
  }
  async *watch(body,signal){
    for await(const frame of this.books.watch(this.authorize(body),signal))yield JSON.stringify(frame)
  }
}
