interface Asked {
  readonly type: string
  /** Answers with `value`, or with what the runtime answers now. */
  readonly answer: (value?: unknown) => void
  readonly fail: (cause: unknown) => void
}

/** Lets a fake runtime answer some calls late. A call of a type in `held` waits until the test takes it. */
export function lateAnswers() {
  const held = new Set<string>()
  const asked: Asked[] = []
  return {
    held,
    reply<Value>(type: string, value: () => Value): Promise<Value> {
      if (!held.has(type)) return Promise.resolve(value())
      return new Promise<Value>((resolve, reject) => {
        // SAFETY: the test hands over an answer of the type that it named.
        // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: a test names the answer by its call type
        asked.push({ type, answer: (given) => { resolve(given === undefined ? value() : given as Value) }, fail: reject })
      })
    },
    /** How many calls of `type` wait. */
    waiting: (type: string): number => asked.filter((call) => call.type === type).length,
    /** Takes the oldest waiting call of `type`. */
    take(type: string): Asked {
      const index = asked.findIndex((call) => call.type === type)
      const [call] = index < 0 ? [] : asked.splice(index, 1)
      if (call === undefined) throw new Error(`No ${type} waits`)
      return call
    },
  }
}
