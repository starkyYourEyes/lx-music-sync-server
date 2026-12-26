import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, afterEach, before, describe, it } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import WebSocket from 'ws'
import { File, MAX_GZIP_OUTPUT, MAX_WS_PAYLOAD, SYNC_CODE, SYNC_CLOSE_CODE } from '../src/constants'
import defaultConfig from '../src/defaultConfig'
import { toMD5 } from '../src/utils'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-hardening-'))
global.lx = { logPath: root, dataPath: root, userPath: path.join(root, 'users'), config: defaultConfig }
fs.mkdirSync(global.lx.userPath)
const { getUserDirname } = require('../src/user/data') as typeof import('../src/user/data')
const { aesEncrypt, rsaDecrypt } = require('../src/utils/tools') as typeof import('../src/utils/tools')
const { sendMessage } = require('../src/server/server') as typeof import('../src/server/server')
const password = randomBytes(24).toString('hex')
const fullPassword = randomBytes(24).toString('hex')
const roomPassword = 'p' + randomBytes(4).toString('hex')
const host = '127.0.0.1'
const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

after(() => fs.rmSync(root, { recursive: true, force: true }))

async function launchServer(mode: 'normal' | 'duplicate' | 'invalid-config' = 'normal', profile?: { config: boolean, env?: string }, prepare?: (dir: string, userDir: string) => void) {
  const dir = fs.mkdtempSync(path.join(root, 'server-'))
  const logPath = path.join(dir, 'logs')
  const configPath = path.join(dir, mode === 'invalid-config' ? 'settings.json' : 'settings.js')
  const config = { 'env.LX_USER_full': mode === 'duplicate' ? password : fullPassword, 'listProfile.enabled': profile?.config }
  fs.writeFileSync(configPath, mode === 'invalid-config' ? roomPassword : [
    'require(' + JSON.stringify(require.resolve('./fixtures/hardeningConfig')) + ')',
    'module.exports = ' + JSON.stringify(config),
  ].join('\n'))
  const userDir = path.join(dir, File.userDir, getUserDirname('full'))
  fs.mkdirSync(userDir, { recursive: true })
  const clients = Object.fromEntries(Array.from({ length: 102 }, (_, i) => {
    const clientId = 'device-' + String(i)
    return [clientId, { clientId, deviceName: clientId, key: '', isMobile: false, lastConnectDate: 0 }]
  }))
  fs.writeFileSync(path.join(userDir, File.userDevicesJSON), JSON.stringify({ userName: 'full', clients }))
  prepare?.(dir, userDir)

  const probe = net.createServer()
  probe.listen(0, host)
  await once(probe, 'listening')
  const { port } = probe.address() as net.AddressInfo
  await new Promise<void>((resolve, reject) => probe.close(err => err ? reject(err) : resolve()))

  const child = fork(path.resolve(__dirname, '../src/index.ts'), [], {
    silent: true,
    execArgv: ['-r', 'ts-node/register', '-r', 'tsconfig-paths/register'],
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LX_USER_'))),
      BIND_IP: host, PORT: String(port), LOG_PATH: logPath, DATA_PATH: dir, CONFIG_PATH: configPath,
      PROXY_HEADER: 'x-test-ip', LX_USER_alice: mode === 'invalid-config' ? undefined : password,
      LIST_PROFILE_ENABLED: profile?.env,
    },
  })
  let stdout = ''
  let stderr = ''
  child.stdout!.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const output = () => stdout + '\n' + stderr
  const closed = once(child, 'close')
  function assertNoPasswords() {
    assert.ok([password, fullPassword, roomPassword].every(value => !output().includes(value)), 'child output contained a password')
  }
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await closed
    assertNoPasswords()
  }
  return { child, port, closed, stop, assertNoPasswords, logPath, dir, output }
}

type Server = Awaited<ReturnType<typeof launchServer>>
function get(port: number, pathname: string, headers: Record<string, string> = {}) {
  return new Promise<{ code: number, body: string }>((resolve, reject) => {
    const req = http.get({ host, port, path: pathname, headers, agent: false }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('error', reject)
      res.on('end', () => resolve({ code: res.statusCode!, body }))
    })
    req.on('error', reject)
    req.setTimeout(3000, () => req.destroy(new Error('HTTP response timed out')))
  })
}

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10000
  while (!await check()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for server')
    await delay(20)
  }
}

async function ready(server: Server) {
  await until(async() => {
    assert.equal(server.child.exitCode, null, 'server exited before listening')
    return get(server.port, '/hello').then(res => res.code === 200, () => false)
  })
}

async function signal(server: Server, action: string, expected: string | boolean = action) {
  const ack = once(server.child, 'message', { signal: AbortSignal.timeout(3000) })
  server.child.send(action)
  assert.equal((await ack)[0], expected)
}

function pair(server: Server, device: string, secret = password, ip = host, headers: Record<string, string> = {}) {
  const keyBody = publicKey.split('\n').filter(line => line && !line.startsWith('-----')).join('')
  const text = [SYNC_CODE.authMsg, keyBody, device, 'lx_music_mobile'].join('\n')
  const key = Buffer.from(toMD5(secret).substring(0, 16)).toString('base64')
  return get(server.port, '/ah', { m: aesEncrypt(text, key), 'x-test-ip': ip, ...headers })
}

async function connect(server: Server, device: string) {
  const res = await pair(server, device)
  assert.equal(res.code, 200)
  const info = JSON.parse(rsaDecrypt(Buffer.from(res.body, 'base64'), privateKey).toString())
  const query = new URLSearchParams({ i: info.clientId, t: aesEncrypt(SYNC_CODE.msgConnect, info.key) })
  const ws = new WebSocket('ws://' + host + ':' + String(server.port) + '/socket?' + query.toString())
  await once(ws, 'open', { signal: AbortSignal.timeout(3000) })
  return ws
}

async function assertCloses(ws: WebSocket, data: string | Buffer, code: number) {
  const close = once(ws, 'close', { signal: AbortSignal.timeout(3000) })
  ws.send(data)
  assert.equal((await close)[0], code)
}

describe('sync server connection isolation', () => {
  let server: Server
  before(async() => {
    server = await launchServer()
    await ready(server)
  })
  after(async() => { if (server) await server.stop() })
  afterEach(async() => {
    assert.equal(server.child.exitCode, null)
    assert.equal(server.child.signalCode, null)
    assert.deepEqual(await get(server.port, '/hello'), { code: 200, body: SYNC_CODE.helloMsg })
    server.assertNoPasswords()
  })

  it('pairs and opens a mobile WebSocket', async() => {
    const ws = await connect(server, 'mobile')
    assert.equal(ws.readyState, WebSocket.OPEN)
    ws.close()
  })

  it('logs the requested device ID when a socket closes before key information is available', async() => {
    await signal(server, 'device removed after upgrade')
    const ws = await connect(server, 'removed-device')
    const [code] = await once(ws, 'close', { signal: AbortSignal.timeout(3000) })
    assert.equal(code, SYNC_CLOSE_CODE.failed)
    const clientId = new URL(ws.url).searchParams.get('i')
    assert.ok(clientId)
    const accessLog = path.join(server.logPath, 'access.log')
    await until(() => fs.readFileSync(accessLog, 'utf8').includes('deconnection ' + clientId))
  })

  it('isolates a UTF-8 receiver error while another device still answers pings', async() => {
    const healthy = await connect(server, 'online')
    try {
      const ws = await connect(server, 'utf8-test')
      await assertCloses(ws, 'fixture-utf8-error', 1007)
      const pong = once(healthy, 'pong', { signal: AbortSignal.timeout(3000) })
      healthy.ping('still online')
      assert.equal((await pong)[0].toString(), 'still online')
      assert.match(server.output(), /alice utf8-test[^\n]*Invalid WebSocket frame/)
    } finally {
      healthy.close()
    }
  })

  it('closes when decoded gzip data exceeds the output limit', async() => {
    assert.equal(MAX_GZIP_OUTPUT, 128 * 1024 * 1024)
    const ws = await connect(server, 'gzip-test')
    const data = JSON.stringify({ name: 'fixture', data: randomBytes(16384).toString('base64') })
    await assertCloses(ws, 'cg_' + gzipSync(data).toString('base64'), SYNC_CLOSE_CODE.failed)
    assert.match(server.output(), /decrypt message error/)
  })

  it('closes a 32 MiB + 1 byte binary frame with message-too-big', async() => {
    assert.equal(MAX_WS_PAYLOAD, 32 * 1024 * 1024)
    const ws = await connect(server, 'payload-test')
    await assertCloses(ws, Buffer.alloc(32 * 1024 * 1024 + 1), 1009)
  })

  it('keeps malformed JSON content out of diagnostic logs', async() => {
    const ws = await connect(server, 'parse-error')
    await assertCloses(ws, roomPassword, SYNC_CLOSE_CODE.failed)
  })

  it('closes a socket if saving the connection state fails before sync', async() => {
    await signal(server, 'connection setup error')
    const ws = await connect(server, 'setup-error')
    const [code] = await once(ws, 'close', { signal: AbortSignal.timeout(3000) })
    assert.equal(code, SYNC_CLOSE_CODE.failed)
    assert.match(server.output(), /connection setup failed:[^\n]*alice setup-error/)
  })

  it('ends an RSA failure with a fixed 500 without registering the device', async() => {
    await signal(server, 'invalid public key')
    assert.deepEqual(await pair(server, 'invalid-key'), { code: 500, body: 'Internal Server Error' })
    assert.equal((await pair(server, 'after-rsa-failure')).code, 200)
    const devicesPath = path.join(server.dir, File.userDir, getUserDirname('alice'), File.userDevicesJSON)
    await until(() => fs.existsSync(devicesPath) && fs.readFileSync(devicesPath, 'utf8').includes('after-rsa-failure'))
    assert.ok(!fs.readFileSync(devicesPath, 'utf8').includes('invalid-key'))
  })

  it('reports a full device store without counting the internal error as an auth failure', async() => {
    const ip = '192.0.2.1'
    for (let i = 0; i < 9; i++) {
      assert.equal((await get(server.port, '/ah', { 'x-test-ip': ip })).code, 401)
    }
    assert.deepEqual(await pair(server, 'new-device', fullPassword, ip), { code: 500, body: 'Internal Server Error' })
    assert.match(server.output(), /max keys[^\n]*full[^\n]*remove an old device/i)
    assert.equal((await pair(server, 'allowed', password, ip)).code, 200)
    assert.equal((await get(server.port, '/ah', { 'x-test-ip': ip })).code, 401)
    assert.equal((await pair(server, 'blocked', password, ip)).code, 403)
  })

  it('writes the unhandled rejection stack to errors.log and keeps serving', async() => {
    await signal(server, 'rejection')
    await until(() => /fixture unhandled rejection\n\s+at /.test(fs.readFileSync(path.join(server.logPath, 'errors.log'), 'utf8')))
  })
})

describe('playlist profile startup configuration', () => {
  for (const [config, env, expected] of [
    [true, undefined, true],
    [false, 'true', true],
    [false, '1', true],
    [true, 'false', false],
    [true, '0', false],
    [true, 'invalid', true],
  ] as const) {
    it(`resolves config ${config} and LIST_PROFILE_ENABLED=${env} to ${expected}`, async() => {
      const server = await launchServer('normal', { config, env })
      try {
        await ready(server)
        await signal(server, 'list profile enabled', expected)
      } finally {
        await server.stop()
      }
    })
  }
})

describe('damaged files at start', () => {
  const kept = (dir: string, name: string) => fs.readdirSync(dir).filter(file => file.startsWith(name + '.corrupt-'))

  for (const [damage, content] of [['empty', ''], ['cut off', '{"userName":"full","clients":{"device-0"'], ['without devices', '{"userName":"full"}']]) {
    it(`starts with one user's device list ${damage}; the others connect and this user can pair again`, async() => {
      const server = await launchServer('normal', undefined, (_dir, userDir) => { fs.writeFileSync(path.join(userDir, File.userDevicesJSON), content) })
      try {
        await ready(server)
        const ws = await connect(server, 'other user')
        ws.close()
        assert.equal((await pair(server, 'paired again', fullPassword)).code, 200)
        const userDir = path.join(server.dir, File.userDir, getUserDirname('full'))
        const devicesPath = path.join(userDir, File.userDevicesJSON)
        await until(() => fs.existsSync(devicesPath) && fs.readFileSync(devicesPath, 'utf8').includes('paired again'))
        const [file, ...others] = kept(userDir, File.userDevicesJSON)
        assert.deepEqual(others, [])
        assert.equal(fs.readFileSync(path.join(userDir, file), 'utf8'), content)
        assert.match(fs.readFileSync(path.join(server.logPath, 'errors.log'), 'utf8'), /devices\.json\.corrupt-/)
      } finally {
        await server.stop()
      }
    })
  }

  it('starts when a device list cannot be read, leaves it alone, and knows its devices as soon as it can be read', async() => {
    const key = randomBytes(16).toString('base64')
    const server = await launchServer('normal', undefined, (_dir, userDir) => {
      const devicesPath = path.join(userDir, File.userDevicesJSON)
      const clients = { known: { clientId: 'known', deviceName: 'known', key, isMobile: false, lastConnectDate: 0 } }
      fs.writeFileSync(devicesPath + '.kept', JSON.stringify({ userName: 'full', clients }))
      fs.unlinkSync(devicesPath)
      fs.mkdirSync(devicesPath)
    })
    const open = async() => {
      const query = new URLSearchParams({ i: 'known', t: aesEncrypt(SYNC_CODE.msgConnect, key) })
      const ws = new WebSocket('ws://' + host + ':' + String(server.port) + '/socket?' + query.toString())
      await once(ws, 'open', { signal: AbortSignal.timeout(3000) })
      ws.close()
    }
    try {
      await ready(server)
      const ws = await connect(server, 'other user')
      ws.close()
      assert.deepEqual(await pair(server, 'refused', fullPassword), { code: 500, body: 'Internal Server Error' })
      const userDir = path.join(server.dir, File.userDir, getUserDirname('full'))
      assert.ok(fs.statSync(path.join(userDir, File.userDevicesJSON)).isDirectory())
      assert.match(fs.readFileSync(path.join(server.logPath, 'errors.log'), 'utf8'), /EISDIR/)
      // the device keeps trying, which must not count as failed logins
      for (let i = 0; i < 12; i++) await assert.rejects(open(), /401/)
      const devicesPath = path.join(userDir, File.userDevicesJSON)
      fs.rmdirSync(devicesPath)
      fs.renameSync(devicesPath + '.kept', devicesPath)
      await open()
    } finally {
      await server.stop()
    }
  })

  it('blocks unknown devices as usual when there is a file between the user folders', async() => {
    const server = await launchServer('normal', undefined, dir => { fs.writeFileSync(path.join(dir, File.userDir, 'backup.tar.gz'), '') })
    try {
      await ready(server)
      const login = async() => (await get(server.port, '/ah', { i: 'unknown', m: 'x', 'x-test-ip': '192.0.2.9' })).code
      for (let i = 0; i < 10; i++) assert.equal(await login(), 401)
      assert.equal(await login(), 403)
    } finally {
      await server.stop()
    }
  })

  it('starts with an empty server information file', async() => {
    const server = await launchServer('normal', undefined, dir => { fs.writeFileSync(path.join(dir, File.serverInfoJSON), '') })
    try {
      await ready(server)
      const { code, body } = await get(server.port, '/id')
      assert.equal(code, 200)
      const serverInfoPath = path.join(server.dir, File.serverInfoJSON)
      await until(() => fs.existsSync(serverInfoPath))
      const { serverId, version } = JSON.parse(fs.readFileSync(serverInfoPath, 'utf8'))
      assert.equal(body, SYNC_CODE.idPrefix + String(serverId))
      assert.equal(version, 2)
      assert.equal(kept(server.dir, File.serverInfoJSON).length, 1)
    } finally {
      await server.stop()
    }
  })
})

describe('devices of a user that was renamed or removed in the config', () => {
  const key = randomBytes(16).toString('base64')
  const device = (clientId: string) => ({ clientId, deviceName: clientId, key, isMobile: false, lastConnectDate: 0 })
  const login = (server: Server, clientId: string, ip: string, clientKey = key) => {
    return get(server.port, '/ah', { i: clientId, m: aesEncrypt(SYNC_CODE.authMsg + clientId, clientKey), 'x-test-ip': ip })
  }
  const closeCode = async(server: Server, clientId: string, ip: string) => {
    const query = new URLSearchParams({ i: clientId, t: aesEncrypt(SYNC_CODE.msgConnect, key) })
    const ws = new WebSocket('ws://' + host + ':' + String(server.port) + '/socket?' + query.toString(), { headers: { 'x-test-ip': ip } })
    return (await once(ws, 'close', { signal: AbortSignal.timeout(3000) }))[0]
  }
  let server: Server
  before(async() => {
    server = await launchServer('normal', undefined, (dir, userDir) => {
      const oldDir = path.join(dir, File.userDir, getUserDirname('old name'))
      fs.mkdirSync(oldDir)
      fs.writeFileSync(path.join(oldDir, File.userDevicesJSON), JSON.stringify({ userName: 'old name', clients: { left: device('left') } }))
      fs.writeFileSync(path.join(userDir, File.userDevicesJSON), JSON.stringify({ userName: 'full', clients: { known: device('known') } }))
    })
    await ready(server)
  })
  after(async() => { if (server) await server.stop() })

  it('refuses their old key, which makes the apps ask for the code, and never blocks the address for it', async() => {
    const ip = '192.0.2.20'
    for (let i = 0; i < 12; i++) assert.deepEqual(await login(server, 'left', ip), { code: 401, body: SYNC_CODE.msgAuthFailed })
    assert.equal((await login(server, 'known', ip)).code, 200)
    assert.equal((await pair(server, 'paired again', password, ip)).code, 200)
  })

  it('does not let anybody try codes with the ID of such a device, because these refusals are not counted', async() => {
    assert.equal((await pair(server, 'guess', password, '192.0.2.23', { i: 'left' })).code, 401)
  })

  it('ends the connection of an app that is running with the code that stops it from trying again', async() => {
    for (let i = 0; i < 12; i++) assert.equal(await closeCode(server, 'left', '192.0.2.21'), SYNC_CLOSE_CODE.failed)
  })

  it('still counts wrong keys for a device whose user exists', async() => {
    const ip = '192.0.2.22'
    const wrongKey = randomBytes(16).toString('base64')
    for (let i = 0; i < 10; i++) assert.equal((await login(server, 'known', ip, wrongKey)).code, 401)
    assert.equal((await login(server, 'known', ip)).code, 403)
  })

  it('does not make the apps ask for a code when there are no users at all, as with a config that cannot be read: no code would be right', async() => {
    const server = await launchServer('invalid-config', undefined, (dir, userDir) => {
      fs.writeFileSync(path.join(userDir, File.userDevicesJSON), JSON.stringify({ userName: 'full', clients: { known: device('known') } }))
    })
    try {
      await ready(server)
      assert.match(server.output(), /No User/)
      assert.equal((await login(server, 'known', host)).code, 200)
      assert.equal(await closeCode(server, 'known', host), SYNC_CLOSE_CODE.failed)
    } finally {
      await server.stop()
    }
  })
})

describe('process diagnostics', () => {
  it('names both users with duplicate passwords without exposing credentials', async() => {
    const server = await launchServer('duplicate')
    try {
      await until(() => server.child.exitCode !== null)
      await server.closed
      assert.match(server.output(), /User password duplicate[^\n]*alice[^\n]*full/)
    } finally {
      await server.stop()
    }
  })

  it('reports config syntax errors without quoting the input', async() => {
    const server = await launchServer('invalid-config')
    try {
      await ready(server)
      assert.match(server.output(), /Read config error/)
    } finally {
      await server.stop()
    }
  })

  it('flushes the uncaught exception stack and exits with a failure code', async() => {
    const server = await launchServer()
    try {
      await ready(server)
      server.child.send('exception')
      await until(() => server.child.exitCode !== null)
      const [code, sig] = await server.closed
      assert.equal(sig, null)
      assert.ok(code > 0)
      assert.match(fs.readFileSync(path.join(server.logPath, 'errors.log'), 'utf8'), /fixture uncaught exception\n\s+at /)
    } finally {
      await server.stop()
    }
  })
})

describe('message2call sendMessage', () => {
  function socket(readyState: number) {
    const closed: number[] = []
    const ws = { readyState, close: (code: number) => closed.push(code) } as unknown as LX.Socket
    return { ws, closed }
  }
  it('drops a reply after disconnection', () => {
    const { ws, closed } = socket(WebSocket.CLOSED)
    assert.doesNotThrow(() => sendMessage(ws, { name: 'reply' }))
    assert.deepEqual(closed, [])
  })
  it('throws synchronously for a disconnected request', () => {
    const { ws } = socket(WebSocket.CLOSED)
    assert.throws(() => sendMessage(ws, { name: 'request', path: ['example'] }), /disconnected/)
  })
  it('closes without throwing when a reply cannot be serialized', () => {
    const { ws, closed } = socket(WebSocket.OPEN)
    assert.doesNotThrow(() => sendMessage(ws, { name: 'reply', data: 1n }))
    assert.deepEqual(closed, [SYNC_CLOSE_CODE.failed])
  })
  it('propagates request serialization failures to the caller', () => {
    const { ws, closed } = socket(WebSocket.OPEN)
    assert.throws(() => sendMessage(ws, { name: 'request', path: ['example'], data: 1n }), TypeError)
    assert.deepEqual(closed, [])
  })
  it('contains a transport close failure while discarding an unserializable reply', () => {
    const { ws } = socket(WebSocket.OPEN)
    ws.close = () => { throw new Error('fixture close failure') }
    assert.doesNotThrow(() => sendMessage(ws, { name: 'reply', data: 1n }))
  })
})
