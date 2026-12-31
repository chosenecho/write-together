// Use the locked validator and Zod. Only substitute services supplied by DSH.
import { registerHooks } from 'node:module'
const host = new Map([
  ['@deepseek-ai/cordis', 'export const Service={init:Symbol.for("service-init")}'],
  ['@deepseek-ai/dsh-tools', 'export const defineTool=x=>x'],
  ['@deepseek-ai/dsh-storage-domain', 'export const defineDomain=x=>x'],
  ['@deepseek-ai/dsh-home-paths', 'export const dshCachePath=()=>null'],
  ['@deepseek-ai/dsh-typert-protocol/remote-info',
   'export const createTypertRemoteInfo=spec=>({descriptors:Object.values(spec.methods)})'],
  ['@deepseek-ai/dsh-typert-protocol', `
    export class TypertRemoteService { constructor(ctx, id) { this.ctx = ctx; this.id = id } }
    export const principalOf = () => undefined
    export class RemoteError extends Error {}
    export const Remote = config => (_, {name}) => {
      globalThis.registrations.push([name, config.mode ?? 'request'])
    }`]
])
globalThis.registrations = []
registerHooks({
  resolve(id, ctx, next) {
    if (host.has(id)) return { url: 'data:text/javascript,' + encodeURIComponent(host.get(id)), shortCircuit: true }
    if (id === 'zod' || id === '@deepseek-ai/schemastery') return next(id, {...ctx, parentURL: new URL('../../markdown/build.mjs', import.meta.url).href})
    return next(id, ctx)
  }
})
