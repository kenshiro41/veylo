import * as v from "valibot";

function isObjectInput(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

// Valibot's object schemas accept arrays; maintain the application's object-only contract.
export function checkedObject<const Entries extends v.ObjectEntries>(entries: Entries) {
  const schema = v.object(entries);
  return v.pipe(v.custom<v.InferInput<typeof schema>>(isObjectInput), schema);
}

export function checkedLooseObject<const Entries extends v.ObjectEntries>(entries: Entries) {
  const schema = v.looseObject(entries);
  const pipeline = v.pipe(
    v.custom<v.InferInput<typeof schema>>(isObjectInput),
    v.rawTransform(({ dataset, addIssue, NEVER }) => {
      const input = dataset.value;
      const parsed = v.safeParse(schema, input);
      if (!parsed.success) {
        for (const issue of parsed.issues) {
          addIssue({ message: issue.message, path: issue.path });
        }
        return NEVER;
      }
      // Preserve Zod's own unknown JSON fields without restoring __proto__ or inherited keys.
      for (const key of ["constructor", "prototype"]) {
        if (Object.hasOwn(entries, key) || !Object.prototype.propertyIsEnumerable.call(input, key))
          continue;
        Object.defineProperty(parsed.output, key, {
          value: input[key],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return parsed.output;
    }),
  );
  return { ...pipeline, entries };
}

export function checkedVariant<
  const Key extends string,
  const Options extends v.VariantOptions<Key>,
>(key: Key, options: Options) {
  const schema = v.variant(key, options);
  return v.pipe(v.custom<v.InferInput<typeof schema>>(isObjectInput), schema);
}

function isPlainRecord(input: unknown): boolean {
  if (!isObjectInput(input)) return false;
  const constructor = input.constructor;
  if (typeof constructor !== "function") return true;
  const prototype: unknown = constructor.prototype;
  return isObjectInput(prototype) && Object.hasOwn(prototype, "isPrototypeOf");
}

// A string-keyed record preserves ordinary own properties and excludes prototype setters.
export const stringRecordSchema = v.pipe(
  v.custom<Record<string, unknown>>(isPlainRecord),
  v.check((input) =>
    Object.getOwnPropertySymbols(input).every(
      (key) => !Object.prototype.propertyIsEnumerable.call(input, key),
    ),
  ),
  v.transform((input) =>
    Object.fromEntries(Object.entries(input).filter(([key]) => key !== "__proto__")),
  ),
);
