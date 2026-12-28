/** One attach that streams rows, such as `feed`: writes its preface and hands each read of the socket to
 *  `onData` until the connection ends, which settles it. A connection error
 *  rejects. An abort of `signal` ends the connection, also one that is still
 *  opening. */
export function readAccountFeed(socketPath: string, preface: Uint8Array, onData: (chunk: Uint8Array) => void, signal: AbortSignal): Promise<void> {
  const ended = Promise.withResolvers<void>()
  let socket: { end(): void } | undefined
  const stop = (): void => {
    socket?.end()
    ended.resolve()
  }
  if (signal.aborted) return Promise.resolve()
  signal.addEventListener("abort", stop, { once: true })
  Bun.connect({
    unix: socketPath,
    socket: {
      open(opened) {
        socket = opened
        if (signal.aborted) opened.end()
        else opened.write(preface)
      },
      data(_socket, chunk) { if (!signal.aborted) onData(chunk) },
      error(_socket, error) { ended.reject(error) },
      close() { ended.resolve() },
    },
  }).catch(ended.reject)
  return ended.promise.finally(() => { signal.removeEventListener("abort", stop) })
}
