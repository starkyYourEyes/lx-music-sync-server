import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-user-api-sync-'))
global.lx = {
  logPath: path.join(tmpDir, 'logs'),
  dataPath: path.join(tmpDir, 'data'),
  userPath: path.join(tmpDir, 'data', 'users'),
  config: {
    serverName: 'test',
    'proxy.enabled': false,
    'proxy.header': 'x-real-ip',
    maxSnapshotNum: 10,
    'list.addMusicLocationType': 'top',
    'listProfile.enabled': false,
    users: [],
  },
}
fs.mkdirSync(global.lx.userPath, { recursive: true })
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getUserDirname, getUserSpace } = require('@/user') as typeof import('@/user')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { createModuleEvent } = require('@/event') as typeof import('@/event')
global.lx.config.users.push({
  name: 'alice',
  password: 'pw',
  dataPath: path.join(global.lx.userPath, getUserDirname('alice')),
})
fs.mkdirSync(global.lx.config.users[0].dataPath, { recursive: true })
createModuleEvent()

const createData = (updatedAt: number): LX.Sync.UserApi.Data => ({
  source: 'desktop',
  updatedAt,
  apis: [{
    id: 'api_1',
    name: 'Example',
    description: 'Example source',
    author: 'tester',
    homepage: 'https://example.com',
    version: '1.0.0',
    allowShowUpdateAlert: true,
    scriptEncoding: 'plain',
    script: 'module.exports = {}',
  }],
})

const testStableMD5IgnoresUpdatedAt = (getStableUserApiMD5: (data: LX.Sync.UserApi.Data) => string) => {
  assert.equal(
    getStableUserApiMD5(createData(1)),
    getStableUserApiMD5(createData(2)),
    'updatedAt must not change userApi sync md5',
  )
}

const testBroadcastsOnlyReadySameUserClients = async(
  broadcastUserApiOverwrite: (
    wss: LX.SocketServer,
    userName: string,
    data: LX.Sync.UserApi.Data,
    excludeIds?: string[],
  ) => Promise<void>,
) => {
  const delivered: string[] = []
  const clients = [
    {
      userInfo: { name: 'alice' },
      moduleReadys: { userApi: true },
      remoteQueueUserApi: {
        onUserApiSyncAction: async(action: LX.Sync.UserApi.ActionList) => {
          delivered.push(`alice-ready:${action.action}`)
        },
      },
    },
    {
      userInfo: { name: 'alice' },
      moduleReadys: { userApi: false },
      remoteQueueUserApi: {
        onUserApiSyncAction: async() => {
          delivered.push('alice-not-ready')
        },
      },
    },
    {
      userInfo: { name: 'bob' },
      moduleReadys: { userApi: true },
      remoteQueueUserApi: {
        onUserApiSyncAction: async() => {
          delivered.push('bob-ready')
        },
      },
    },
  ]
  const wss = { clients } as unknown as LX.SocketServer

  await broadcastUserApiOverwrite(wss, 'alice', createData(1))

  assert.deepEqual(delivered, ['alice-ready:user_api_data_overwrite'])
}

const testInitialSyncSendsOnlyWhenMD5Differs = async(
  sync: (socket: LX.Socket) => Promise<void>,
  getStableUserApiMD5: (data: LX.Sync.UserApi.Data) => string,
) => {
  const userSpace = getUserSpace('alice')
  await userSpace.userApiManage.overwriteUserApiData(createData(10))
  const sent: LX.Sync.UserApi.Data[] = []
  const socket = {
    userInfo: { name: 'alice' },
    keyInfo: { clientId: 'client_1', isMobile: true },
    feature: { userApi: { skipSnapshot: true } },
    moduleReadys: { userApi: false },
    onClose: () => () => {},
    remoteQueueUserApi: {
      user_api_sync_get_md5: async() => 'remote-md5',
      user_api_sync_set_data: async(data: LX.Sync.UserApi.Data) => {
        sent.push(data)
      },
      user_api_sync_finished: async() => {},
    },
  } as unknown as LX.Socket

  await sync(socket)

  assert.equal(sent.length, 1)
  assert.equal(sent[0].apis[0].script, 'module.exports = {}')
  assert.equal(socket.moduleReadys.userApi, true)

  sent.splice(0, sent.length)
  socket.moduleReadys.userApi = false
  socket.remoteQueueUserApi.user_api_sync_get_md5 = async() => getStableUserApiMD5(await userSpace.userApiManage.getUserApiData())

  await sync(socket)

  assert.equal(sent.length, 0)
  assert.equal(socket.moduleReadys.userApi, true)
}

const testDesktopInitialSyncPullsRemoteData = async(
  sync: (socket: LX.Socket) => Promise<void>,
) => {
  const userSpace = getUserSpace('alice')
  await userSpace.userApiManage.overwriteUserApiData({ source: 'desktop', updatedAt: 0, apis: [] }, null)
  const desktopData = {
    ...createData(40),
    apis: [{
      ...createData(40).apis[0],
      id: 'desktop_api',
      script: 'module.exports = { source: "desktop" }',
    }],
  }
  let setDataCalled = false
  const socket = {
    userInfo: { name: 'alice' },
    keyInfo: { clientId: 'desktop_1', isMobile: false },
    feature: { userApi: { skipSnapshot: true } },
    moduleReadys: { userApi: false },
    onClose: () => () => {},
    broadcast: () => {},
    remoteQueueUserApi: {
      user_api_sync_get_md5: async() => 'desktop-md5',
      user_api_sync_get_data: async() => desktopData,
      user_api_sync_set_data: async() => {
        setDataCalled = true
      },
      user_api_sync_finished: async() => {},
    },
  } as unknown as LX.Socket

  await sync(socket)

  const localData = await userSpace.userApiManage.getUserApiData()
  const localStoreData = await userSpace.userApiManage.getUserApiStoreData()
  assert.equal(setDataCalled, false)
  assert.equal(localData.apis[0].id, 'desktop_api')
  assert.equal(localData.apis[0].script, 'module.exports = { source: "desktop" }')
  assert.equal(localStoreData.ownerClientId, 'desktop_1')
  assert.equal(socket.moduleReadys.userApi, true)
}

const testOwnerDesktopCanUpdateExistingServerData = async(
  sync: (socket: LX.Socket) => Promise<void>,
) => {
  const userSpace = getUserSpace('alice')
  await userSpace.userApiManage.overwriteUserApiData({
    ...createData(90),
    apis: [{
      ...createData(90).apis[0],
      id: 'owner_old_api',
      script: 'module.exports = { source: "old-owner-data" }',
    }],
  }, 'desktop_owner')
  const ownerData = {
    ...createData(100),
    apis: [{
      ...createData(100).apis[0],
      id: 'owner_new_api',
      script: 'module.exports = { source: "new-owner-data" }',
    }],
  }
  let setDataCalled = false
  const socket = {
    userInfo: { name: 'alice' },
    keyInfo: { clientId: 'desktop_owner', isMobile: false },
    feature: { userApi: { skipSnapshot: true } },
    moduleReadys: { userApi: false },
    onClose: () => () => {},
    broadcast: () => {},
    remoteQueueUserApi: {
      user_api_sync_get_md5: async() => 'owner-new-md5',
      user_api_sync_get_data: async() => ownerData,
      user_api_sync_set_data: async() => {
        setDataCalled = true
      },
      user_api_sync_finished: async() => {},
    },
  } as unknown as LX.Socket

  await sync(socket)

  const localStoreData = await userSpace.userApiManage.getUserApiStoreData()
  assert.equal(setDataCalled, false)
  assert.equal(localStoreData.ownerClientId, 'desktop_owner')
  assert.equal(localStoreData.apis[0].id, 'owner_new_api')
  assert.equal(localStoreData.apis[0].script, 'module.exports = { source: "new-owner-data" }')
  assert.equal(socket.moduleReadys.userApi, true)
}

const testSecondDesktopDoesNotOverwriteExistingServerData = async(
  sync: (socket: LX.Socket) => Promise<void>,
) => {
  const userSpace = getUserSpace('alice')
  const existingData = {
    ...createData(50),
    apis: [{
      ...createData(50).apis[0],
      id: 'desktop_a_api',
      script: 'module.exports = { source: "desktop-a" }',
    }],
  }
  await userSpace.userApiManage.overwriteUserApiData(existingData, 'desktop_a')

  const sentToDesktopB: LX.Sync.UserApi.Data[] = []
  const socket = {
    userInfo: { name: 'alice' },
    keyInfo: { clientId: 'desktop_2', isMobile: false },
    feature: { userApi: { skipSnapshot: true } },
    moduleReadys: { userApi: false },
    onClose: () => () => {},
    broadcast: () => {},
    remoteQueueUserApi: {
      user_api_sync_get_md5: async() => 'empty-desktop-md5',
      user_api_sync_get_data: async() => ({ source: 'desktop', updatedAt: 60, apis: [] }),
      user_api_sync_set_data: async(data: LX.Sync.UserApi.Data) => {
        sentToDesktopB.push(data)
      },
      user_api_sync_finished: async() => {},
    },
  } as unknown as LX.Socket

  await sync(socket)

  const localData = await userSpace.userApiManage.getUserApiData()
  const localStoreData = await userSpace.userApiManage.getUserApiStoreData()
  assert.equal(localData.apis[0].id, 'desktop_a_api')
  assert.equal(localData.apis[0].script, 'module.exports = { source: "desktop-a" }')
  assert.equal(localStoreData.ownerClientId, 'desktop_a')
  assert.equal(sentToDesktopB.length, 1)
  assert.equal(sentToDesktopB[0].apis[0].id, 'desktop_a_api')
  assert.equal(socket.moduleReadys.userApi, true)
}

const testInitializedEmptyServerDataIsProtected = async(
  sync: (socket: LX.Socket) => Promise<void>,
) => {
  const userSpace = getUserSpace('alice')
  await userSpace.userApiManage.overwriteUserApiData({ source: 'desktop', updatedAt: 70, apis: [] }, 'desktop_a')
  const sentToDesktopB: LX.Sync.UserApi.Data[] = []
  const socket = {
    userInfo: { name: 'alice' },
    keyInfo: { clientId: 'desktop_3', isMobile: false },
    feature: { userApi: { skipSnapshot: true } },
    moduleReadys: { userApi: false },
    onClose: () => () => {},
    broadcast: () => {},
    remoteQueueUserApi: {
      user_api_sync_get_md5: async() => 'desktop-with-stale-source-md5',
      user_api_sync_get_data: async() => createData(80),
      user_api_sync_set_data: async(data: LX.Sync.UserApi.Data) => {
        sentToDesktopB.push(data)
      },
      user_api_sync_finished: async() => {},
    },
  } as unknown as LX.Socket

  await sync(socket)

  const localData = await userSpace.userApiManage.getUserApiData()
  const localStoreData = await userSpace.userApiManage.getUserApiStoreData()
  assert.equal(localData.apis.length, 0)
  assert.equal(localStoreData.ownerClientId, 'desktop_a')
  assert.equal(sentToDesktopB.length, 1)
  assert.equal(sentToDesktopB[0].apis.length, 0)
  assert.equal(socket.moduleReadys.userApi, true)
}

const testNonOwnerDesktopActionIsIgnored = async(
  onUserApiSyncAction: (socket: LX.Socket, action: LX.Sync.UserApi.ActionList) => Promise<void>,
) => {
  const userSpace = getUserSpace('alice')
  await userSpace.userApiManage.overwriteUserApiData({
    ...createData(110),
    apis: [{
      ...createData(110).apis[0],
      id: 'owner_api',
      script: 'module.exports = { source: "owner" }',
    }],
  }, 'desktop_owner')
  const socket = {
    userInfo: { name: 'alice' },
    keyInfo: { clientId: 'desktop_intruder', isMobile: false },
    moduleReadys: { userApi: true },
    broadcast: () => {},
    remoteQueueUserApi: {},
  } as unknown as LX.Socket

  await onUserApiSyncAction(socket, {
    action: 'user_api_data_overwrite',
    data: {
      ...createData(120),
      apis: [{
        ...createData(120).apis[0],
        id: 'intruder_api',
        script: 'module.exports = { source: "intruder" }',
      }],
    },
  })

  const localStoreData = await userSpace.userApiManage.getUserApiStoreData()
  assert.equal(localStoreData.ownerClientId, 'desktop_owner')
  assert.equal(localStoreData.apis[0].id, 'owner_api')
  assert.equal(localStoreData.apis[0].script, 'module.exports = { source: "owner" }')
}

const testLocalEventBroadcastsLocalChangesOnly = async(
  registerEvent: (wss: LX.SocketServer) => void,
  unregisterEvent: () => void,
) => {
  const delivered: LX.Sync.UserApi.ActionList[] = []
  const wss = {
    clients: [{
      userInfo: { name: 'alice' },
      moduleReadys: { userApi: true },
      remoteQueueUserApi: {
        onUserApiSyncAction: async(action: LX.Sync.UserApi.ActionList) => {
          delivered.push(action)
        },
      },
    }],
  } as unknown as LX.SocketServer

  registerEvent(wss)
  await global.event_userApi.user_api_data_overwrite('alice', createData(20), false)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].action, 'user_api_data_overwrite')

  await global.event_userApi.user_api_data_overwrite('alice', createData(30), true)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(delivered.length, 1)
  unregisterEvent()
}

void (async() => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const {
    getStableUserApiMD5,
    broadcastUserApiOverwrite,
    registerEvent,
    unregisterEvent,
  } = require('@/modules/userApi/sync/localEvent') as typeof import('@/modules/userApi/sync/localEvent')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { sync } = require('@/modules/userApi/sync/sync') as typeof import('@/modules/userApi/sync/sync')
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const handler = require('@/modules/userApi/sync/handler').default as typeof import('@/modules/userApi/sync/handler').default

  testStableMD5IgnoresUpdatedAt(getStableUserApiMD5)
  await testBroadcastsOnlyReadySameUserClients(broadcastUserApiOverwrite)
  await testInitialSyncSendsOnlyWhenMD5Differs(sync, getStableUserApiMD5)
  await testDesktopInitialSyncPullsRemoteData(sync)
  await testOwnerDesktopCanUpdateExistingServerData(sync)
  await testSecondDesktopDoesNotOverwriteExistingServerData(sync)
  await testInitializedEmptyServerDataIsProtected(sync)
  await testNonOwnerDesktopActionIsIgnored(handler.onUserApiSyncAction)
  await testLocalEventBroadcastsLocalChangesOnly(registerEvent, unregisterEvent)
})()
