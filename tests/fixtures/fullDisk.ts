// 由 snapshotStorage.test.ts 在限制了文件大小的进程里运行：小的快照写得进去，索引和设备列表会写到一半失败
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import defaultConfig from '../../src/defaultConfig'

const [root, name] = process.argv.slice(2)
global.lx = {
  logPath: path.join(root, 'logs'),
  dataPath: root,
  userPath: path.join(root, 'users'),
  config: { ...defaultConfig, maxSnapshotNum: 0, users: [{ name, password: 'pw', dataPath: '' }] },
}
const { getUserSpace } = require('../../src/user') as typeof import('../../src/user')
require('../../src/event').createModuleEvent()

const run = async() => {
  const { dataManage, listManage, dislikeManage } = getUserSpace(name)
  for (const id of ['three', 'four', 'five']) {
    await global.event_list.list_music_add(name, 'default', [{ id } as unknown as LX.Music.MusicInfo], 'top', true)
    await global.event_dislike.dislike_music_add(name, [{ name: id, singer: '' }], true)
    for (const { clientId } of dataManage.getAllClientKeyInfo()) {
      await listManage.updateDeviceSnapshotKey(clientId, await listManage.createSnapshot())
      await dislikeManage.updateDeviceSnapshotKey(clientId, await dislikeManage.createSnapshot())
    }
    dataManage.saveClientKeyInfo(dataManage.getAllClientKeyInfo()[0])
    await delay(200)
  }
  // 放不下的快照要报错，不能当作已经存好
  const songs = Array.from({ length: 1000 }, (_, i) => ({ id: `song-${i}` }) as unknown as LX.Music.MusicInfo)
  await global.event_list.list_music_add(name, 'default', songs, 'top', true)
  await listManage.createSnapshot().then(() => { throw new Error('the snapshot was reported as saved') }, () => {})
  await delay(200)
  console.log('edited')
}
void run()
