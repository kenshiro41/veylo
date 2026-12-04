import { strict as assert } from "node:assert";
import * as v from "valibot";
import { D1AccountRepository } from "../../packages/db/src/index";
import { seal } from "../../packages/crypto/src/index";
import { d1, disposeD1, initD1 } from "../../tests/fixtures/d1";
import legacy from "../../tests/fixtures/legacy-backup.json";
import { keyBundleSchema } from "../../packages/shared/src/index";

async function profileKeyHistory() {
  const samples: unknown[] = [];
  const measuredDb = {
    ...d1,
    prepare(sql: string) {
      const query = d1.prepare(sql);
      if (sql.startsWith('update "users"') && sql.includes(" returning ")) {
        query.raw = (async () => {
          const { meta, results } = await query.run();
          samples.push({ rowsRead: meta.rows_read, rowsWritten: meta.rows_written });
          return results.map((row) => Object.values(row));
        }) as typeof query.raw;
      }
      return query;
    },
  };
  const accounts = new D1AccountRepository(measuredDb);
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const encoder = new TextEncoder();
  const bytes = (input: unknown) => encoder.encode(JSON.stringify(input)).byteLength;
  for (const generations of [1, 100, 101]) {
    const master = await seal(key, new Uint8Array(32), "synthetic-vmk");
    const bundle = v.parse(keyBundleSchema, {
      ...legacy.bundle,
      v: 1,
      id: crypto.randomUUID(),
      vaults: (["notes", "passwords"] as const).map((kind) => ({
        id: crypto.randomUUID(),
        kind,
        keyVersion: generations,
        master,
        recovery: master,
        previous: Array.from({ length: generations - 1 }, (_, i) => ({
          keyVersion: i + 1,
          master,
          recovery: master,
        })),
      })),
    });
    await accounts.register({
      bundle,
      deviceId: crypto.randomUUID(),
      deviceHash: crypto.randomUUID(),
      name: "local test",
      sessionHash: crypto.randomUUID(),
      expiresAt: Date.now() + 60_000,
      credential: { id: crypto.randomUUID(), publicKey: "AAAA", counter: 0, transports: [] },
    });
    const sharedWrap = await seal(key, new Uint8Array(32 * generations), "synthetic-workspace");
    const start = samples.length;
    for (let baseVersion = 1; baseVersion <= 5; baseVersion++) {
      const result = await accounts.updateKeys(bundle.id, bundle, baseVersion);
      assert.equal(result?.bundleVersion, baseVersion + 1);
    }
    assert.equal(samples.length - start, 5);
    console.log(JSON.stringify({
      generations,
      bundleBytes: bytes(bundle),
      requestBytes: bytes({ bundle, baseVersion: 1 }),
      sharedEnvelopeBytes: bytes(sharedWrap),
      keyBundleWrites: samples.slice(start),
    }));
  }
}

await initD1();
try {
  await profileKeyHistory();
} finally {
  await disposeD1();
}
