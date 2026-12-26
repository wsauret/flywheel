import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto"
import { Redacted } from "effect"
import type { CertificateKey } from "../aws/aws-signature.js"

/** What setup makes for one cloud identity: the certificate that AWS trusts, and the one with which Flywheel proves
 *  who it is. */
export interface IdentityCertificates {
  /** The certificate of the authority, in PEM. AWS holds it as the trust anchor. */
  readonly authority: string
  readonly key: CertificateKey
}

const VALID_YEARS = 10
/** AWS refuses a certificate that starts in its future, and clocks differ. */
const CLOCK_MARGIN_MS = 5 * 60_000

/** Makes a P-256 authority and one certificate that it signs, both X.509 version 3 (RFC 5280). The authority's private
 *  key is dropped here, so nobody can ever make a second certificate that AWS would trust. */
export function makeIdentityCertificates(name: string, now = new Date()): IdentityCertificates {
  const authority = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const own = generateKeyPairSync("ec", { namedCurve: "P-256" })
  const notBefore = new Date(now.getTime() - CLOCK_MARGIN_MS)
  const notAfter = new Date(notBefore)
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + VALID_YEARS)
  const issuer = { name: `${name} authority`, key: authority.privateKey }
  const validity = { notBefore, notAfter }
  const authorityId = createHash("sha1").update(spki(authority.publicKey)).digest()
  // The first bits keep the number positive and its length fixed.
  const serial = BigInt(`0x4${randomBytes(16).toString("hex").slice(1)}`)
  return {
    authority: pem(certificate({ serial: 1n, subject: issuer.name, publicKey: authority.publicKey, issuer, validity, extensions: [
      extension(OID.basicConstraints, true, sequence(BOOLEAN_TRUE)),
      extension(OID.keyUsage, true, KEY_CERT_SIGN),
      extension(OID.subjectKeyIdentifier, false, element(TAG.octetString, authorityId)),
    ] })),
    key: {
      certificate: certificate({ serial, subject: name, publicKey: own.publicKey, issuer, validity, extensions: [
        extension(OID.keyUsage, true, DIGITAL_SIGNATURE),
        extension(OID.authorityKeyIdentifier, false, sequence(element(TAG.context0Primitive, authorityId))),
      ] }).toString("base64"),
      serial: serial.toString(),
      privateKey: Redacted.make(own.privateKey.export({ type: "pkcs8", format: "pem" }).toString()),
    },
  }
}

const TAG = { boolean: 0x01, integer: 0x02, bitString: 0x03, octetString: 0x04, oid: 0x06, utf8String: 0x0c, utcTime: 0x17, sequence: 0x30, set: 0x31, context0Primitive: 0x80, context0: 0xa0, context3: 0xa3 } as const
/** Object identifiers, in their DER content bytes. */
const OID = { ecdsaWithSha256: "2a8648ce3d040302", commonName: "550403", subjectKeyIdentifier: "551d0e", keyUsage: "551d0f", basicConstraints: "551d13", authorityKeyIdentifier: "551d23" } as const

/** One DER element: its tag, its length, and its content. A certificate stays far below 64 KiB. */
function element(tag: number, ...content: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(content)
  const { length } = body
  const size = length < 0x80 ? [length] : length < 0x100 ? [0x81, length] : [0x82, length >> 8, length & 0xff]
  return Buffer.concat([Buffer.from([tag, ...size]), body])
}
const sequence = (...content: readonly Uint8Array[]): Buffer => element(TAG.sequence, ...content)
const oid = (hex: string): Buffer => element(TAG.oid, Buffer.from(hex, "hex"))
const BOOLEAN_TRUE = element(TAG.boolean, Buffer.from([0xff]))
/** Key usage bits, after the count of unused bits. */
const DIGITAL_SIGNATURE = element(TAG.bitString, Buffer.from([7, 0x80]))
const KEY_CERT_SIGN = element(TAG.bitString, Buffer.from([2, 0x04]))
const extension = (id: string, critical: boolean, value: Uint8Array): Buffer => sequence(oid(id), ...(critical ? [BOOLEAN_TRUE] : []), element(TAG.octetString, value))
const commonName = (name: string): Buffer => sequence(element(TAG.set, sequence(oid(OID.commonName), element(TAG.utf8String, Buffer.from(name)))))
const utcTime = (at: Date): Buffer => element(TAG.utcTime, Buffer.from(at.toISOString().replace(/[-:T]|\.\d{3}/g, "").slice(2)))
const spki = (key: KeyObject): Buffer => key.export({ type: "spki", format: "der" })

/** A positive integer, whose first bit is 0. */
function integer(value: bigint): Buffer {
  const hex = value.toString(16)
  const bytes = Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, "hex")
  return element(TAG.integer, ...((bytes[0] ?? 0) >= 0x80 ? [Buffer.from([0])] : []), bytes)
}

function certificate(of: {
  readonly serial: bigint
  readonly subject: string
  readonly publicKey: KeyObject
  readonly issuer: { readonly name: string; readonly key: KeyObject }
  readonly validity: { readonly notBefore: Date; readonly notAfter: Date }
  readonly extensions: readonly Uint8Array[]
}): Buffer {
  const algorithm = sequence(oid(OID.ecdsaWithSha256))
  const version3 = element(TAG.context0, integer(2n))
  const content = sequence(version3, integer(of.serial), algorithm, commonName(of.issuer.name), sequence(utcTime(of.validity.notBefore), utcTime(of.validity.notAfter)),
    commonName(of.subject), spki(of.publicKey), element(TAG.context3, sequence(...of.extensions)))
  return sequence(content, algorithm, element(TAG.bitString, Buffer.from([0]), createSign("SHA256").update(content).sign(of.issuer.key)))
}

const pem = (der: Buffer): string => `-----BEGIN CERTIFICATE-----\n${der.toString("base64").replace(/.{64}(?=.)/g, "$&\n")}\n-----END CERTIFICATE-----\n`
