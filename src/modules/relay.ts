import { WebSocket } from 'ws'
import { SYNC_CLOSE_CODE } from '@/constants'

/**
 * 把一台设备的修改转发给同一个用户的其他设备，并记录每台设备手上是哪一份快照。
 * 记录的快照不能比设备手上的新：设备下次连接时，快照里有而它没有的，会当成是在它上面删掉的。
 * 旧一些影响小得多，只是下次多合并一点；除非删掉的又加了回来，会再被删一次
 */
export const createRelay = <Action>(
  module: 'list' | 'dislike',
  send: (client: LX.Socket, action: Action) => Promise<void>,
  record: (client: LX.Socket, key: string) => Promise<void>,
) => {
  /** 正在同步的设备，在它同步完之前先留着的修改 */
  const held = new WeakMap<LX.Socket, Array<() => void>>()
  /** 已经发给设备、还没有得到确认的修改的数量 */
  const unconfirmed = new WeakMap<LX.Socket, number>()

  const deliver = async(client: LX.Socket, action: Action, key: string) => {
    unconfirmed.set(client, (unconfirmed.get(client) ?? 0) + 1)
    try {
      await send(client, action)
      await record(client, key)
    } catch (err: any) {
      // TODO send status
      client.close(SYNC_CLOSE_CODE.failed)
      console.log(err.message)
    } finally {
      unconfirmed.set(client, unconfirmed.get(client)! - 1)
    }
  }

  return {
    /**
     * 取走服务端的数据、准备发给正在同步的设备时调用，中间不能有等待。
     * 从这时起，别处的修改不在取走的数据里，设备也还不能接收，先留着
     */
    hold(socket: LX.Socket) {
      held.set(socket, [])
    },
    /** 设备同步完了，按顺序补发留着的修改，之后的直接发 */
    finish(socket: LX.Socket) {
      const deliveries = held.get(socket) ?? []
      held.delete(socket)
      socket.moduleReadys[module] = true
      for (const deliver of deliveries) deliver()
    },
    /** 设备同步完了没有。它对同步结束的回复和第一条修改可能一起到达，这时还没来得及调用 finish，等一下再看 */
    async isFinished(socket: LX.Socket) {
      if (!socket.moduleReadys?.[module]) await new Promise<void>(resolve => { setImmediate(resolve) })
      return !!socket.moduleReadys?.[module]
    },
    /** 同步失败时，留着的修改等它下次连接再合并 */
    drop(socket: LX.Socket) {
      held.delete(socket)
    },
    /**
     * 发给其他设备。key 是服务端改完以后的快照，要在改完以后马上调用，先后才不会乱。
     * 不等它们确认：有一台没响应时（比如在后台被挂起了）要等很久
     */
    broadcast(socket: LX.Socket, action: Action, key: string) {
      socket.broadcast(client => {
        if (client.userInfo?.name != socket.userInfo.name || client.keyInfo.clientId == socket.keyInfo.clientId) return
        const deliveries = held.get(client)
        if (deliveries) deliveries.push(() => { void deliver(client, action, key) })
        else if (client.moduleReadys?.[module]) void deliver(client, action, key)
      })
    },
    /**
     * 设备自己改的已经在它手上。但还有没确认的修改，或者连接正在断开时，快照里会有它没收到的，不能算：
     * 有一条它处理失败就会断开，断开前后收到的修改仍然会处理
     */
    async recordSender(socket: LX.Socket, key: string) {
      if (socket.readyState == WebSocket.OPEN && !unconfirmed.get(socket)) await record(socket, key)
    },
  }
}
