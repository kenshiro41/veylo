import { strict as assert } from "node:assert";
import { type D1Database, type D1PreparedStatement } from "@cloudflare/workers-types";
import * as v from "valibot";
import { D1AccountRepository } from "../../packages/db/src/index";
import { generateRecoveryKey, rotateVaultWithNewAccessKey, rotateWorkspace, seal, setupVault, unlockWithAccessKey, unlockWorkspaces, wrapWorkspaceKey } from "../../packages/crypto/src/index";
import { fullLegacyVault } from "../../tests/fixtures/personal-key-history";
import { d1, disposeD1, initD1 } from "../../tests/fixtures/d1";
import legacy from "../../tests/fixtures/legacy-backup.json";
import { keyBundleSchema, type Workspace } from "../../packages/shared/src/index";

async function profileKeyHistory() {
  const samples: unknown[] = [];
  const reads: unknown[] = [];
  const tracked = new WeakSet<D1PreparedStatement>();
  const measuredDb: D1Database = {
    exec: d1.exec,
    withSession: d1.withSession,
    dump: d1.dump,
    prepare(sql: string) {
      const query = d1.prepare(sql);
      if (sql.startsWith('update "users"') || sql.startsWith('update "workspace_members"')) tracked.add(query);
      const sample = sql.startsWith('select "segment" from "key_history_segments"')
        ? reads
        : sql.startsWith('update "users"') && sql.includes(" returning ") ? samples : undefined;
      if (sample) {
        query.raw = (async () => {
          const { meta, results } = await query.run();
          sample.push({ rowsRead: meta.rows_read, rowsWritten: meta.rows_written });
          return results.map((row) => Object.values(row));
        }) as typeof query.raw;
      }
      return query;
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      const results = await d1.batch<T>(statements);
      if (statements.some((query) => tracked.has(query))) {
        samples.push({
          rowsRead: results.reduce((sum, { meta }) => sum + meta.rows_read, 0),
          rowsWritten: results.reduce((sum, { meta }) => sum + meta.rows_written, 0),
        });
      }
      return results;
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
  await profileSegmentedHistory(measuredDb, samples, reads);
  await profileSharedHistory(measuredDb, samples, reads);
}

async function profileSharedHistory(binding: D1Database, samples: unknown[], reads: unknown[]) {
  const accounts = new D1AccountRepository(binding);
  const { bundle, keys, vakBytes } = await setupVault(generateRecoveryKey());
  vakBytes.fill(0);
  const sessionHash = crypto.randomUUID();
  await accounts.register({
    bundle,
    deviceId: crypto.randomUUID(),
    deviceHash: crypto.randomUUID(),
    name: "local test",
    sessionHash,
    expiresAt: Date.now() + 60_000,
    credential: { id: crypto.randomUUID(), publicKey: "AAAA", counter: 0, transports: [] },
  });
  const repository = new D1AccountRepository(binding, sessionHash);
  const id = crypto.randomUUID();
  const ownerId = bundle.id;
  const raw = crypto.getRandomValues(new Uint8Array(100 * 32));
  let workspace: Workspace = { id, ownerId, keyVersion: 100, metadata: null, access: await wrapWorkspaceKey(bundle, keys, id, raw) };
  raw.fill(0);
  assert(await repository.createWorkspace(ownerId, workspace));
  await binding.prepare("update vaults set key_version = 100 where id = ?").bind(id).run();
  await unlockWorkspaces(keys, bundle, [workspace]);
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  for (const baseVersion of [100, 101, 102, 103, 104, 105, 106]) {
    const start = samples.length;
    const next = await rotateWorkspace(bundle, keys, workspace);
    assert(await repository.stopSharing(ownerId, next, baseVersion));
    assert.equal(samples.length, start + 1);
    const startRead = reads.length;
    const page = await repository.workspaceKeyHistory(ownerId, id, baseVersion + 1);
    assert.equal(reads.length, startRead + 1);
    await unlockWorkspaces(keys, bundle, [next], async (_, head) => page.find((segment) => segment.head.keyVersion === head.keyVersion));
    assert(keys.has(id + ":1"));
    workspace = next;
    console.log(JSON.stringify({
      format: "workspace",
      generations: next.keyVersion,
      requestBytes: bytes({ baseVersion, access: next.access, metadata: next.metadata, history: next.history }),
      wrappedKeyBytes: bytes(next.access.wrappedKey),
      segmentBytes: next.history ? bytes(next.history) : 0,
      writes: samples.at(-1),
      pageBytes: bytes(page),
      historyPageRead: reads.at(-1),
    }));
  }
}

async function profileSegmentedHistory(binding: D1Database, samples: unknown[], reads: unknown[]) {
  const accounts = new D1AccountRepository(binding);
  const { bundle, recoveryKey, vault, vakBytes } = await fullLegacyVault();
  const sessionHash = crypto.randomUUID();
  await accounts.register({
    bundle,
    deviceId: crypto.randomUUID(),
    deviceHash: crypto.randomUUID(),
    name: "local test",
    sessionHash,
    expiresAt: Date.now() + 60_000,
    credential: { id: crypto.randomUUID(), publicKey: "AAAA", counter: 0, transports: [] },
  });
  let current = bundle;
  const repository = new D1AccountRepository(binding, sessionHash);
  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const legacyStart = samples.length;
  const legacy = await accounts.updateKeys(bundle.id, bundle, 1);
  assert.equal(legacy?.bundleVersion, 2);
  console.log(JSON.stringify({
    generations: 101,
    format: "legacy-personal",
    bundleBytes: bytes(bundle),
    requestBytes: bytes({ bundle, baseVersion: 1 }),
    keyBundleWrites: samples.slice(legacyStart),
  }));
  for (const baseVersion of [2, 3, 4, 5, 6, 7]) {
    const start = samples.length;
    const rotated = await rotateVaultWithNewAccessKey(current, vault.id, recoveryKey);
    const options = { nextAccessKeyVersion: rotated.accessKeyVersion, grants: [] };
    const updated = await accounts.updateKeys(bundle.id, rotated.bundle, baseVersion, options);
    assert.equal(updated?.bundleVersion, baseVersion + 1);
    assert.equal(samples.length, start + 1);
    current = rotated.bundle;
    const opened = await unlockWithAccessKey(current, rotated.vakBytes, async (id, head) =>
      (await repository.personalKeyHistory(bundle.id, id, head.keyVersion))[0],
    );
    assert(opened.has(`${vault.id}:1`));
    const startRead = reads.length;
    const page = await repository.personalKeyHistory(bundle.id, vault.id, current.vaults[0].keyVersion);
    assert.equal(page.length, baseVersion - 1);
    assert.equal(reads.length, startRead + 1);
    console.log(JSON.stringify({
      generations: current.vaults[0].keyVersion,
      bundleBytes: bytes(current),
      requestBytes: bytes({ bundle: current, baseVersion, ...options }),
      segmentBytes: bytes(current.vaults[0].history),
      keyBundleWrites: samples.slice(start),
      pageBytes: bytes(page),
      historyPageRead: reads.at(-1),
    }));
    rotated.vakBytes.fill(0);
  }
  vakBytes.fill(0);
}

await initD1();
try {
  await profileKeyHistory();
} finally {
  await disposeD1();
}
