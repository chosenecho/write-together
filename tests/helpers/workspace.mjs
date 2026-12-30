import assert from 'node:assert/strict'
import {posix} from 'node:path'
import {document} from '../../files.mjs'

const LIMIT = 1024 * 1024

export function localScope(sessionId, rootDir = '/work') {
  return {sessionId, roots: [{host: {kind: 'local'}, rootDir}]}
}

export function fixture() {
  const files = new Map()
  const stats = {readBytes: 0, writes: []}
  let revision = 0
  const control = {
    files, stats,
    put(path, text) {
      const version = String(++revision)
      files.set(path, {type: 'file', version, text, size: Buffer.byteLength(text)})
      return version
    },
    putBytes(path, bytes) {
      const version = String(++revision)
      files.set(path, {type: 'file', version, bytes, size: bytes.length})
      return version
    },
    onRead: null,
  }
  const fs = {
    resolve: (path, {cwd = '/'} = {}) => posix.resolve(cwd, path),
    processPath: path => path,
    contains: (root, path) => path.startsWith(root + '/'),
    listDir: async root => {
      const entries = new Map()
      for (const [path, file] of files) {
        if (!path.startsWith(root + '/')) continue
        const [name, ...rest] = path.slice(root.length + 1).split('/')
        if (rest.length) entries.set(name, {name, type: 'directory', target: root + '/' + name, size: 0})
        else if (/\.(md|txt)$/i.test(name)) entries.set(name, {name, type: 'file', target: path, size: file.size})
      }
      return [...entries.values()]
    },
    stat: async path => {
      const file = files.get(path)
      if (!file) throw Object.assign(Error('not found'), {code: 'FS_NOT_FOUND'})
      return {type: file.type ?? 'file', version: file.version, size: file.size}
    },
    readBytes: (path, _signal, limit) => {
      stats.readBytes++
      const file = files.get(path)
      control.onRead?.(path, file)
      const bytes = file.bytes ?? Buffer.from(file.text)
      return bytes.subarray(0, limit)
    },
    writeText(path, text, options, _signal, policy) {
      if(!options || !Object.hasOwn(options,'createMode')) throw Object.assign(Error('FS_INVALID_ARGUMENT'),{code:'FS_INVALID_ARGUMENT'})
      assert.equal(options.createMode,0o644)
      assert.deepEqual(Object.keys(options).sort(),['createMode','expected'])
      const intent=options.expected
      stats.writes.push({path, text, intent, options, policy})
      if (intent.kind === 'createIfAbsent') assert.equal(files.has(path), false, 'create must not overwrite')
      else {
        assert.equal(intent.kind, 'replaceIfVersion')
        if(intent.version!==files.get(path)?.version) throw Object.assign(Error('stale version'),{code:'FS_STALE_VERSION'})
      }
      const version = control.put(path, text)
      return {version}
    },
  }
  const ctx = {
    fs,
    workingDirectory: {ensure: async () => '/work'},
    workspaceFiles: {scopeOf: id => id === 's' ? localScope(id) : undefined},
  }
  const call = (data = {}) => document(ctx, {sessionId: 's', path: '写作/a.md', ...data})
  return {control, fs, ctx, call}
}
