const pending = new WeakMap<LX.Socket, Set<Promise<unknown>>>()

export function trackListQueue(socket: LX.Socket, queue: LX.Sync.ClientSyncListActions): LX.Sync.ClientSyncListActions {
  const calls = new Set<Promise<unknown>>()
  pending.set(socket, calls)
  return new Proxy(queue, {
    get(target, method: keyof LX.Sync.ClientSyncListActions) {
      return (...args: unknown[]) => {
        const call: Promise<unknown> = Reflect.apply(target[method], target, args)
        calls.add(call)
        const settled = () => { calls.delete(call) }
        void call.then(settled, settled)
        return call
      }
    },
  })
}

export async function afterListCalls<T>(socket: LX.Socket, sample: () => Promise<T>) {
  const calls = pending.get(socket)
  while (calls?.size) await Promise.allSettled(calls)
  return sample()
}
