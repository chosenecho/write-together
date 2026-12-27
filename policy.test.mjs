// L1 单元测试：文稿写入必须携带当前会话解析出的实时沙箱策略（W09）。
import test from 'node:test'
import assert from 'node:assert/strict'
import {document} from './files.mjs'

test('工作区写入携带实时会话沙箱策略，只读策略拒绝保存与新建，无会话时拒绝写入', async () => {
  const session = {id: 's'}
  const policy = {mode: 'workspace-write', workspaceRoot: '/selected'}
  const seen = []
  const ctx = {
    get: name => name === 'sandboxPolicy'
      ? {resolve: args => {assert.equal(args.session, session); return policy}}
      : undefined,
    sessions: {get: id => id === 's' ? session : undefined},
    workspaceFiles: {scopeOf: id => ({sessionId:id,roots:[{host:{kind:'local'},rootDir:'/selected'}]})},
    fs: {
      resolve: (path, options) => path.startsWith('/') ? path : options.cwd + '/' + path,
      processPath: path => path,
      contains: (root, path) => path.startsWith(root + '/'),
      stat: async path => files.get(path),
      writeText: async (path, text, intent, signal, actual) => {
        seen.push({path, intent, policy: actual})
        assert.equal(actual, policy)
        if (actual.mode === 'read-only') throw Error('denied')
        return {version: String(seen.length)}
      },
    },
  }
  const files = new Map()
  await document(ctx, {sessionId: 's', action: 'create', path: 'a.md', text: 'draft'})
  assert.equal(seen[0].intent.kind, 'createIfAbsent')
  assert.equal(seen[0].policy, policy)

  policy.mode = 'read-only'
  await assert.rejects(document(ctx, {sessionId: 's', action: 'save', path: 'a.md', text: '修改', version: '1'}), /denied/)
  await assert.rejects(document(ctx, {sessionId: 's', action: 'create', path: 'b.md', text: 'draft'}), /denied/)

  assert.equal(seen.length,1)
  policy.mode='workspace-write'
  await document(ctx,{sessionId:'s',action:'save',path:'a.md',text:'修改',version:'1'})
  assert.equal(seen[1].policy, policy)
  assert.equal(seen[1].intent.kind,'replaceIfVersion')
  assert.equal(seen[1].intent.version,'1')
  ctx.sessions.get = () => undefined
  await assert.rejects(document(ctx, {sessionId: 's', action: 'create', path: 'c.md', text: 'draft'}), /session/)
})
