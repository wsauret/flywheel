/** Typed key for one host that a module calls and that the composition running
 *  the module's work binds. The phantom type is the declared host contract. */
interface ModuleHostHandle<Host> {
  readonly name: string
  readonly __host?: Host
}

export function moduleHostHandle<Host>(name: string): ModuleHostHandle<Host> {
  return { name }
}

export interface ModuleHosts {
  /** The host the composition bound for the handle, or undefined when this
   *  composition runs none. */
  get<Host>(handle: ModuleHostHandle<Host>): Host | undefined
}

declare const boundHost: unique symbol

/** One host bound to the name of its handle. Only `bindModuleHost` makes
 *  one, so the compiler checked the host against the handle's contract. */
interface ModuleHostBinding {
  readonly name: string
  readonly host: unknown
  readonly [boundHost]: true
}

/** Binds `host` to the name of `handle`. `NoInfer` makes the handle alone
 *  set the contract, so a host that does not satisfy it does not compile. */
export function bindModuleHost<Host>(handle: ModuleHostHandle<Host>, host: NoInfer<Host>): ModuleHostBinding {
  // SAFETY: the brand is a compile-time marker with no runtime value; this function is the one place that makes a binding, after the host passed the handle's contract.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: the brand marks bindings this function checked
  return { name: handle.name, host } as ModuleHostBinding
}

/** The hosts a composition owns, each bound to the name of its handle. */
export function composeModuleHosts(bindings: Iterable<ModuleHostBinding>): ModuleHosts {
  const hosts = new Map<string, unknown>(Array.from(bindings, ({ name, host }) => [name, host]))
  return {
    get<Host>(handle: ModuleHostHandle<Host>): Host | undefined {
      // SAFETY: the map is heterogeneous by construction, and each host in it passed the contract of a handle of its name at `bindModuleHost`; the one contract that declares the name declares that handle.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: the handle's phantom type is the declared host contract
      return hosts.get(handle.name) as Host | undefined
    },
  }
}
