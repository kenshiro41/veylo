import * as v from "valibot";

export function isRecord(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

// Valibot's object schemas accept arrays; maintain the application's object-only contract.
export function checkedObject<const Entries extends v.ObjectEntries>(entries: Entries) {
  const schema = v.object(entries);
  return v.pipe(v.custom<v.InferInput<typeof schema>>(isRecord), schema);
}

export function checkedStrictObject<const Entries extends v.ObjectEntries>(entries: Entries) {
  const schema = v.strictObject(entries);
  return v.pipe(v.custom<v.InferInput<typeof schema>>(isRecord), schema);
}

export function checkedLooseObject<const Entries extends v.ObjectEntries>(entries: Entries) {
  const schema = v.looseObject(entries);
  return v.pipe(v.custom<v.InferInput<typeof schema>>(isRecord), schema);
}

export function checkedVariant<
  const Key extends string,
  const Options extends v.VariantOptions<Key>,
>(key: Key, options: Options) {
  const schema = v.variant(key, options);
  return v.pipe(v.custom<v.InferInput<typeof schema>>(isRecord), schema);
}

function isPlainRecord(input: unknown): input is Record<string, unknown> {
  if (!isRecord(input)) return false;
  const prototype: unknown = Object.getPrototypeOf(input);
  return prototype === Object.prototype || prototype === null;
}

// Records represent JSON objects, with unsafe keys excluded by Valibot.
export const stringRecordSchema = v.pipe(
  v.custom<Record<string, unknown>>(isPlainRecord),
  v.record(v.string(), v.unknown()),
);

export function hasValidPreviousKeyVersions(vault: {
  keyVersion: number;
  previous: { keyVersion: number }[];
}) {
  return (
    vault.previous.every((entry) => entry.keyVersion < vault.keyVersion) &&
    new Set(vault.previous.map((entry) => entry.keyVersion)).size === vault.previous.length
  );
}

// Match JSON wire fields without copying large ciphertext strings. Malformed
// cached attachments may also contain arrays, which must remain quarantinable.
export function equalRecords(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, i) => equalRecords(entry, b[i]));
  }
  if (!isPlainRecord(a) || !isPlainRecord(b)) return false;
  const keys = Object.keys(a).filter((key) => a[key] !== undefined);
  return (
    keys.length === Object.keys(b).filter((key) => b[key] !== undefined).length &&
    keys.every((key) => Object.hasOwn(b, key) && equalRecords(a[key], b[key]))
  );
}
