// Deny non-local TCP destinations in the isolated Node host, including clients
// that do not respect HTTP proxy settings. Local named pipes have no port.
const net = require('node:net')
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const input = Array.isArray(args[0]) ? args[0][0] : args[0]
  const host = typeof input === 'object' ? input.host : typeof args[1] === 'string' ? args[1] : undefined
  if (host && !['localhost', '127.0.0.1', '::1'].includes(host)) {
    throw new Error('DSH test permits loopback only')
  }
  return connect.apply(this, args)
}
