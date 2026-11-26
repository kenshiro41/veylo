import * as vb from "valibot";

function isObjectInput(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

// Valibot's object schemas accept arrays; maintain the application's object-only contract.
export function checkedObject<const Entries extends vb.ObjectEntries>(entries: Entries) {
  const schema = vb.object(entries);
  return vb.pipe(vb.custom<vb.InferInput<typeof schema>>(isObjectInput), schema);
}

export function checkedLooseObject<const Entries extends vb.ObjectEntries>(entries: Entries) {
  const schema = vb.looseObject(entries);
  return vb.pipe(vb.custom<vb.InferInput<typeof schema>>(isObjectInput), schema);
}

export function checkedVariant<
  const Key extends string,
  const Options extends vb.VariantOptions<Key>,
>(key: Key, options: Options) {
  const schema = vb.variant(key, options);
  return vb.pipe(vb.custom<vb.InferInput<typeof schema>>(isObjectInput), schema);
}

function isPlainRecord(input: unknown): boolean {
  if (!isObjectInput(input)) return false;
  const constructor = input.constructor;
  if (typeof constructor !== "function") return true;
  const prototype: unknown = constructor.prototype;
  return isObjectInput(prototype) && Object.hasOwn(prototype, "isPrototypeOf");
}

// A string-keyed record preserves ordinary own properties and excludes prototype setters.
export const stringRecordSchema = vb.pipe(
  vb.custom<Record<string, unknown>>(isPlainRecord),
  vb.check((input) =>
    Object.getOwnPropertySymbols(input).every(
      (key) => !Object.prototype.propertyIsEnumerable.call(input, key),
    ),
  ),
  vb.transform((input) =>
    Object.fromEntries(Object.entries(input).filter(([key]) => key !== "__proto__")),
  ),
);
