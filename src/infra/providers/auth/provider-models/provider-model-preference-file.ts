import { isRecord, type UnknownRecord } from "../../../guards/record.js";
import type { AccessProviderAccountIdentity } from "../provider-account.js";
import type { AuthProfileAccess } from "../store/auth-profile-store.js";

const VERSION = 5;
const CURRENT = `model-preferences-v${VERSION}.json`;
const MAX_BYTES = 1024 * 1024;

// Earlier builds still own the unversioned file. Compatibility: last written by v0.1.6.
export const PROVIDER_MODEL_PREFERENCE_FILES = [CURRENT, "model-preferences.json"] as const;

/** An admission refusal with a safe local remedy. The bytes never enter the error. */
export class ProviderModelPreferencesError extends Error {
  override readonly name = "ProviderModelPreferencesError";
}

export interface PreferenceFile {
  readonly name: string;
  readonly bytes: Buffer;
}

/** Only absence permits an import. A refused current file must never reveal older choices. */
export function readPreferenceFile(access: Pick<AuthProfileAccess, "readFile">): PreferenceFile | undefined {
  for (const name of PROVIDER_MODEL_PREFERENCE_FILES) {
    try {
      const bytes = access.readFile(name, MAX_BYTES);
      if (bytes !== undefined) return { name, bytes };
    } catch (cause) {
      throw new ProviderModelPreferencesError(`Flywheel could not read ${name}. Check the file size and access permissions.`, { cause });
    }
  }
  return undefined;
}

/** Admit known versions before decoding any account choices. */
export function parsePreferenceFile(file: PreferenceFile): UnknownRecord {
  let value: unknown;
  try {
    // A replacement character in an account id would move its choices to a different account.
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes));
  } catch {
    throw malformedPreferences(file);
  }
  if (!isRecord(value)) throw malformedPreferences(file);
  const version = value.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) throw malformedPreferences(file);
  if (version > VERSION) {
    throw new ProviderModelPreferencesError(`${file.name} uses version ${version}, which this build cannot read. Update Flywheel or restart with a compatible build. Your preferences are unchanged.`);
  }
  if (file.name === CURRENT && version !== VERSION) throw malformedPreferences(file);
  return value;
}

export function malformedPreferences(file: PreferenceFile): ProviderModelPreferencesError {
  return new ProviderModelPreferencesError(`${file.name} is malformed. Restore a valid copy of this file. Your preferences are unchanged.`);
}

interface StoredAccountPreference {
  readonly account: AccessProviderAccountIdentity;
  readonly enabled?: readonly string[];
  readonly disabled?: readonly string[];
  readonly preferFreeRoutes?: true;
}

/** Publish under the profile lock. Even an empty document records that import is complete. */
export function writePreferenceFile(access: AuthProfileAccess, manualProviders: ReadonlySet<string>, accounts: readonly StoredAccountPreference[], previous?: PreferenceFile): void {
  const encoded = `${JSON.stringify({ version: VERSION, manualProviders: [...manualProviders].sort(), accounts }, null, 2)}\n`;
  if (Buffer.byteLength(encoded) > MAX_BYTES) throw new ProviderModelPreferencesError(`The model preferences exceed the size limit for ${CURRENT}. Your preferences are unchanged.`);
  if (previous?.name === CURRENT && encoded === previous.bytes.toString("utf8")) return;
  try {
    access.writeFile(CURRENT, encoded);
  } catch (cause) {
    throw new ProviderModelPreferencesError(`Flywheel could not confirm the save to ${CURRENT}. Check disk space and access permissions.`, { cause });
  }
}
