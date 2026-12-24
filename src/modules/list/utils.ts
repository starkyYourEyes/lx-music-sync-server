
// 构建列表信息对象，用于统一字段位置顺序
export const buildUserListInfoFull = ({ id, name, source, sourceListId, list, locationUpdateTime }: LX.List.UserListInfoFull) => {
  return {
    id,
    name,
    source,
    sourceListId,
    locationUpdateTime,
    list,
  }
}

// 电脑端更新歌单时每一列都要有，少一列就会失败；手机端新建的歌单不带来源。顺序和上面的一致，比较内容时才会相等
const completeInfo = <T extends LX.List.UserListInfo>({ id, name, source, sourceListId, locationUpdateTime, ...others }: T) => ({
  id,
  name,
  source: source ?? null,
  sourceListId: sourceListId ?? null,
  locationUpdateTime: locationUpdateTime ?? null,
  ...others,
}) as unknown as T

/** 补全歌单信息。收到的和读取的都要补，服务端手里的完整，发出去的才会完整 */
export const completeLists = (data: LX.Sync.List.ListData): LX.Sync.List.ListData => ({
  ...data,
  userList: data.userList.map(completeInfo),
})

/** 按 ids 的顺序挑出要移动的。不认识的 ID 直接跳过，它们可能刚被别的设备删掉 */
export const pickByIds = <T extends { id: string }>(items: T[], ids: string[]) => {
  const map = new Map(items.map(item => [item.id, item]))
  const picked: T[] = []
  for (const id of ids) {
    const item = map.get(id)
    if (!item) continue
    picked.push(item)
    map.delete(id)
  }
  return { picked, rest: items.filter(item => map.has(item.id)) }
}

// 旧版在移动不认识的歌曲时会存进空的条目，快照里和设备上都可能还有
const isSong = (song: LX.Music.MusicInfo | null) => song != null

export const dropEmptySongs = (data: LX.Sync.List.ListData): LX.Sync.List.ListData => ({
  ...data,
  defaultList: data.defaultList.filter(isSong),
  loveList: data.loveList.filter(isSong),
  userList: data.userList.map(list => ({ ...list, list: list.list.filter(isSong) })),
})

/** 整理设备发来的修改：去掉空的条目，补全歌单信息 */
export const cleanAction = (message: LX.Sync.List.ActionList): LX.Sync.List.ActionList => {
  switch (message.action) {
    case 'list_data_overwrite':
      return { ...message, data: { ...message.data, ...completeLists(dropEmptySongs(message.data)) } }
    case 'list_create':
      return { ...message, data: { ...message.data, listInfos: message.data.listInfos.map(completeInfo) } }
    case 'list_update':
      return { ...message, data: message.data.map(completeInfo) }
    case 'list_music_add':
      return { ...message, data: { ...message.data, musicInfos: message.data.musicInfos.filter(isSong) } }
    case 'list_music_move':
      return { ...message, data: { ...message.data, musicInfos: message.data.musicInfos.filter(isSong) } }
    case 'list_music_overwrite':
      return { ...message, data: { ...message.data, musicInfos: message.data.musicInfos.filter(isSong) } }
    case 'list_music_update':
      return { ...message, data: message.data.filter(({ musicInfo }) => isSong(musicInfo)) }
    default:
      return message
  }
}
