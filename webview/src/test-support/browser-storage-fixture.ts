/** A request of the fake IndexedDB. */
class FakeRequest extends EventTarget {
  result: unknown
}

function browserStorage(records: Map<string, unknown>, values: Map<string, string>) {
  const database = {
    close() {},
    transaction() {
      const transaction = new EventTarget()
      let last = Promise.resolve()
      const request = (answer: (made: FakeRequest) => void) => {
        const made = new FakeRequest()
        last = last.then(() => { answer(made); made.dispatchEvent(new Event("success")) })
        const settled = last
        setTimeout(() => { void settled.then(() => { if (settled === last) transaction.dispatchEvent(new Event("complete")) }) }, 0)
        return made
      }
      return Object.assign(transaction, {
        objectStore: () => ({
          get: (key: string) => request((made) => { made.result = records.get(key) }),
          getAllKeys: () => request((made) => { made.result = [...records.keys()] }),
          // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: IndexedDB stores any structured-clone value
          put: (value: unknown, key: string) => request(() => { records.set(key, value) }),
          delete: (key: string) => request(() => { records.delete(key) }),
        }),
      })
    },
  }
  return {
    indexedDB: { open: () => { const made = Object.assign(new FakeRequest(), { result: database }); setTimeout(() => made.dispatchEvent(new Event("success")), 0); return made } },
    sessionStorage: { getItem: () => "tab", setItem() {} },
    localStorage: {
      get length() { return values.size },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  }
}

/** The part of IndexedDB, sessionStorage, and localStorage that saved input
 *  uses, in the browser's globals until it is disposed. It keeps a browser's
 *  order: the requests of a transaction succeed in the order they were made,
 *  then the transaction completes. This tab's id is `tab`. */
export function fakeBrowserStorage() {
  const records = new Map<string, unknown>()
  const values = new Map<string, string>()
  const fake = browserStorage(records, values)
  const names = ["indexedDB", "sessionStorage", "localStorage"] as const
  const before = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, value: fake[name] })
  return {
    /** The checkpoints in IndexedDB. */
    records,
    /** The values in localStorage. */
    values,
    [Symbol.dispose]() {
      for (const [name, descriptor] of before) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}
