// Loaded only by the temporary config of the loopback test server.
import path from 'node:path'
import crypto from 'node:crypto'

// Keep the decompression fixture small. The test verifies the production limit separately.
const limits = require('../../src/constants') as typeof import('../../src/constants')
Object.assign(limits, { MAX_GZIP_OUTPUT: 16384 })

// Drive ws's own invalid-text close handshake with an ordinary, valid text frame.
const validation = require(path.join(path.dirname(require.resolve('ws')), 'lib/validation.js'))
const isValidUTF8 = validation.isValidUTF8
validation.isValidUTF8 = (buf: Buffer) => !buf.equals(Buffer.from('fixture-utf8-error')) && isValidUTF8(buf)

process.on('message', (action: string) => {
  switch (action) {
    case 'list profile enabled':
      process.send!(global.lx.config['listProfile.enabled'] ?? null)
      return
    case 'device removed after upgrade': {
      const { getUserSpace } = require('../../src/user') as typeof import('../../src/user')
      const manager = getUserSpace('alice').dataManage
      const get = manager.getClientKeyInfo
      manager.getClientKeyInfo = id => {
        manager.getClientKeyInfo = () => {
          manager.getClientKeyInfo = get
          return null
        }
        return get(id)
      }
      break
    }
    case 'invalid public key': {
      const encrypt = crypto.publicEncrypt
      crypto.publicEncrypt = (_key, data) => {
        crypto.publicEncrypt = encrypt
        return encrypt('invalid fixture key', data)
      }
      break
    }
    case 'connection setup error': {
      const { getUserSpace } = require('../../src/user') as typeof import('../../src/user')
      const manager = getUserSpace('alice').dataManage
      const save = manager.saveClientKeyInfo
      manager.saveClientKeyInfo = info => {
        if (!info.lastConnectDate) return save(info)
        manager.saveClientKeyInfo = save
        throw new Error('fixture connection setup error')
      }
      break
    }
    case 'rejection':
      void Promise.reject(new Error('fixture unhandled rejection'))
      break
    case 'exception':
      throw new Error('fixture uncaught exception')
  }
  process.send!(action)
})
