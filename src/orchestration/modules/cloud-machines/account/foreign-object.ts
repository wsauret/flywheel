export interface AccountObject {
  /** AWS makes and owns the `service-linked-role`, which it adds to the account at the first use of IAM Roles Anywhere.
   *  Flywheel shows it before a setup and never changes it, so a removal leaves it. */
  readonly kind: "bucket" | "role" | "trust-anchor" | "profile" | "service-linked-role"
  readonly name: string
  /** `incomplete` is Flywheel's own object that an earlier setup did not finish, or that no longer fits. */
  readonly state: "absent" | "incomplete" | "ready"
}

/** An object that has the name of one of ours but is not ours, or has other settings. Flywheel never changes or
 *  deletes it. */
export class ForeignObject extends Error {
  constructor(readonly object: Pick<AccountObject, "kind" | "name">, readonly reason: string) {
    super(reason)
    this.name = "ForeignObject"
  }
}
