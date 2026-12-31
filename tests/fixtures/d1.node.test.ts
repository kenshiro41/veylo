import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, expect, it, vi } from "vite-plus/test";
import { d1, disposeD1, initD1 } from "./d1";
import * as migrations from "./d1-migrations";

const tempDirs: string[] = [];

async function createMigrationDir(files: Record<string, string>) {
  const dir = await mkdtemp(join(tmpdir(), "veylo-d1-migrations-"));
  tempDirs.push(dir);
  await Promise.all(
    Object.entries(files).map(([name, content]) => writeFile(join(dir, name), content, "utf8")),
  );
  return pathToFileURL(`${dir}/`);
}

afterAll(async () => {
  vi.restoreAllMocks();
  await disposeD1();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("rejects queries before initD1 and disposes runtime if migration fails during initD1", async () => {
  await disposeD1();
  await expect(d1.prepare("SELECT 1").all()).rejects.toThrow("Test D1 was not initialized");

  const applySpy = vi
    .spyOn(migrations, "applyMigrations")
    .mockRejectedValueOnce(new Error("MIGRATION_INIT_FAILURE"));
  try {
    await expect(initD1()).rejects.toThrow("MIGRATION_INIT_FAILURE");
  } finally {
    applySpy.mockRestore();
  }
  await expect(d1.prepare("SELECT 1").all()).rejects.toThrow("Test D1 was not initialized");
});

it("applies .sql migrations in sorted order, ignores non-sql/empty items, and rolls back failed files atomically", async () => {
  await initD1();
  const orderedDir = await createMigrationDir({
    "0002_seed.sql": `
      INSERT INTO migration_order (step) VALUES ('second');
      --> statement-breakpoint
      --> statement-breakpoint
      INSERT INTO migration_order (step) VALUES ('third');
    `,
    "0001_init.sql": `
      CREATE TABLE migration_order (id INTEGER PRIMARY KEY AUTOINCREMENT, step TEXT NOT NULL);
      --> statement-breakpoint
      INSERT INTO migration_order (step) VALUES ('first');
    `,
    "notes.txt": "INVALID SQL THAT MUST BE IGNORED;",
    "0003_empty.sql": "   \n--> statement-breakpoint\n  ",
  });

  await migrations.applyMigrations(d1, orderedDir);
  const applied = await d1
    .prepare("SELECT step FROM migration_order ORDER BY id")
    .all<{ step: string }>();
  expect(applied.results.map((row) => row.step)).toStrictEqual(["first", "second", "third"]);

  const failingDir = await createMigrationDir({
    "0001_atomic_fail.sql": `
      INSERT INTO migration_order (step) VALUES ('should_rollback');
      --> statement-breakpoint
      INSERT INTO migration_order (step) VALUES (NULL);
    `,
    "0002_after_fail.sql": "INSERT INTO migration_order (step) VALUES ('must_not_run');",
  });

  await expect(migrations.applyMigrations(d1, failingDir)).rejects.toThrow(
    "NOT NULL constraint failed: migration_order.step",
  );

  const afterFailure = await d1
    .prepare("SELECT step FROM migration_order ORDER BY id")
    .all<{ step: string }>();
  expect(afterFailure.results.map((row) => row.step)).toStrictEqual(["first", "second", "third"]);
});

it("enforces the 100 bind parameter limit and d1.batch() rollback semantics", async () => {
  await initD1();
  await d1.prepare("CREATE TABLE batch_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)").run();

  const tooManyParams = Array.from({ length: 101 }, (_, index) => index);
  const placeholders = tooManyParams.map(() => "?").join(", ");
  await expect(
    d1
      .prepare(`SELECT ${placeholders}`)
      .bind(...tooManyParams)
      .all(),
  ).rejects.toThrow("D1 supports at most 100 bound parameters");

  await expect(
    d1.batch([
      d1.prepare("INSERT INTO batch_items (id, label) VALUES (?, ?)").bind(1, "committed"),
    ]),
  ).resolves.toHaveLength(1);

  await expect(
    d1.batch([
      d1.prepare("INSERT INTO batch_items (id, label) VALUES (?, ?)").bind(2, "rolled_back"),
      d1.prepare("INSERT INTO batch_items (id, label) VALUES (?, ?)").bind(3, null),
    ]),
  ).rejects.toThrow("NOT NULL constraint failed: batch_items.label");

  const rows = await d1.prepare("SELECT id, label FROM batch_items ORDER BY id").all<{
    id: number;
    label: string;
  }>();
  expect(rows.results).toStrictEqual([{ id: 1, label: "committed" }]);
});
