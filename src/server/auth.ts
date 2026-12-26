import type http from 'http'
import { SYNC_CODE } from '@/constants'
import {
  aesEncrypt,
  aesDecrypt,
  rsaEncrypt,
  getIP,
} from '@/utils/tools'
import querystring from 'node:querystring'
import store from '@/utils/cache'
import { getUserSpace, getUserName, setUserName, createClientKeyInfo } from '@/user'
import { toMD5 } from '@/utils'

const getAvailableIP = (req: http.IncomingMessage) => {
  let ip = getIP(req)
  return ip && (store.get<number>(ip) ?? 0) < 10 ? ip : null
}

/** 配对过的设备，它的用户已经不在配置里了（改了名，或者删掉了） */
const isUserGone = (clientId: string, users: LX.Config['users']) => {
  // 一个用户都没有，多半是配置没读出来，这时没有能用的连接码，不要让客户端去要
  if (!users.length) return false
  const userName = getUserName(clientId)
  return !!userName && !users.some(u => u.name == userName)
}

const verifyByKey = (encryptMsg: string, userId: string) => {
  const userName = getUserName(userId)
  if (!userName) return null
  const userSpace = getUserSpace(userName)
  const keyInfo = userSpace.dataManage.getClientKeyInfo(userId)
  if (!keyInfo) return null
  let text
  try {
    text = aesDecrypt(encryptMsg, keyInfo.key)
  } catch (err) {
    return null
  }
  // console.log(text)
  if (text.startsWith(SYNC_CODE.authMsg)) {
    const deviceName = text.replace(SYNC_CODE.authMsg, '') || 'Unknown'
    if (deviceName != keyInfo.deviceName) {
      keyInfo.deviceName = deviceName
      userSpace.dataManage.saveClientKeyInfo(keyInfo)
    }
    return aesEncrypt(SYNC_CODE.helloMsg, keyInfo.key)
  }
  return null
}

const verifyByCode = (encryptMsg: string, users: LX.Config['users']) => {
  for (const userInfo of users) {
    let key = toMD5(userInfo.password).substring(0, 16)
    // const iv = Buffer.from(key.split('').reverse().join('')).toString('base64')
    key = Buffer.from(key).toString('base64')
    // console.log(req.headers.m, authCode, key)
    let text
    try {
      text = aesDecrypt(encryptMsg, key)
    } catch { continue }
    // console.log(text)
    if (text.startsWith(SYNC_CODE.authMsg)) {
      const data = text.split('\n')
      const publicKey = `-----BEGIN PUBLIC KEY-----\n${data[1]}\n-----END PUBLIC KEY-----`
      const deviceName = data[2] || 'Unknown'
      const isMobile = data[3] == 'lx_music_mobile'
      const keyInfo = createClientKeyInfo(deviceName, isMobile)
      const response = rsaEncrypt(Buffer.from(JSON.stringify({
        clientId: keyInfo.clientId,
        key: keyInfo.key,
        serverName: global.lx.config.serverName,
      })), publicKey)
      const userSpace = getUserSpace(userInfo.name)
      userSpace.dataManage.saveClientKeyInfo(keyInfo)
      setUserName(keyInfo.clientId, userInfo.name)
      return response
    }
  }
  return null
}

export const authCode = async(req: http.IncomingMessage, res: http.ServerResponse, users: LX.Config['users']) => {
  let code = 401
  let msg: string = SYNC_CODE.msgAuthFailed

  let ip = getAvailableIP(req)
  if (ip) {
    const userId = typeof req.headers.i == 'string' ? req.headers.i : ''
    // 用户不在了，连上也没有歌单可以同步。拒绝它的旧密钥，客户端才会重新要连接码
    const userGone = isUserGone(userId, users)
    if (!userGone && typeof req.headers.m == 'string' && req.headers.m) {
      const _msg = userId
        ? verifyByKey(req.headers.m, userId)
        : verifyByCode(req.headers.m, users)
      if (_msg != null) {
        msg = _msg
        code = 200
      }
    }

    // 用户不在了不算登录失败，不然几台设备各试几次就会封掉 IP，重新配对也不行了
    if (code != 200 && !userGone) {
      const num = store.get<number>(ip) ?? 0
      // if (num > 20) return
      store.set(ip, num + 1)
    }
  } else {
    code = 403
    msg = SYNC_CODE.msgBlockedIp
  }
  // console.log(req.headers)

  res.writeHead(code)
  res.end(msg)
}

const verifyConnection = (encryptMsg: string, userId: string) => {
  const userName = getUserName(userId)
  // console.log(userName)
  if (!userName) return false
  const userSpace = getUserSpace(userName)
  const keyInfo = userSpace.dataManage.getClientKeyInfo(userId)
  if (!keyInfo) return false
  let text
  try {
    text = aesDecrypt(encryptMsg, keyInfo.key)
  } catch (err) {
    return false
  }
  // console.log(text)
  return text == SYNC_CODE.msgConnect
}
export const authConnect = async(req: http.IncomingMessage) => {
  let ip = getAvailableIP(req)
  if (ip) {
    const query = querystring.parse((req.url as string).split('?')[1])
    const i = query.i
    const t = query.t
    if (typeof i == 'string' && typeof t == 'string' && verifyConnection(t, i)) return

    const num = store.get<number>(ip) ?? 0
    store.set(ip, num + 1)
  }
  throw new Error('failed')
}

