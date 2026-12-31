import { Dexie } from "dexie";
import * as v from "valibot";
import { idSchema } from "@veylo/shared";

export const LEGACY_DB_NAME = "veylo-v1";
const ACCOUNT_DB_PREFIX = "veylo-account-";
export const ACCOUNT_REGISTRY_KEY = "veylo-accounts-v1";

export type AccountKind = "cloud" | "local";

interface AccountRecord {
  id: string;
  kind: AccountKind;
  lastActiveAt: number;
}

export interface AccountRegistry {
  v: 1;
  activeAccountId: string | null;
  pendingLogoutAccountId: string | null;
  accounts: AccountRecord[];
}

const accountRecordSchema = v.object({
  id: idSchema,
  kind: v.picklist(["cloud", "local"]),
  lastActiveAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

const accountRegistrySchema = v.object({
  v: v.literal(1),
  activeAccountId: v.nullable(idSchema),
  pendingLogoutAccountId: v.nullable(idSchema),
  accounts: v.array(accountRecordSchema),
});

export function accountDbName(accountId: string): string {
  return `${ACCOUNT_DB_PREFIX}${v.parse(idSchema, accountId)}`;
}

export function accountStoreExists(accountId: string): Promise<boolean> {
  return Dexie.exists(accountDbName(accountId));
}

function emptyAccountRegistry(): AccountRegistry {
  return {
    v: 1,
    activeAccountId: null,
    pendingLogoutAccountId: null,
    accounts: [],
  };
}

function normalizeRegistry(registry: AccountRegistry): AccountRegistry {
  const known = new Set(registry.accounts.map((entry) => entry.id));
  return {
    v: 1,
    activeAccountId:
      registry.activeAccountId && known.has(registry.activeAccountId)
        ? registry.activeAccountId
        : null,
    pendingLogoutAccountId: registry.pendingLogoutAccountId,
    accounts: registry.accounts,
  };
}

export function readAccountRegistry(): AccountRegistry {
  if (typeof localStorage === "undefined") return emptyAccountRegistry();
  const raw = localStorage.getItem(ACCOUNT_REGISTRY_KEY);
  if (!raw) return emptyAccountRegistry();
  try {
    const parsed: unknown = JSON.parse(raw);
    return normalizeRegistry(v.parse(accountRegistrySchema, parsed));
  } catch {
    return emptyAccountRegistry();
  }
}

function writeAccountRegistry(registry: AccountRegistry): AccountRegistry {
  const normalized = normalizeRegistry(v.parse(accountRegistrySchema, registry));
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(ACCOUNT_REGISTRY_KEY, JSON.stringify(normalized));
  }
  return normalized;
}

export function registerAccount(id: string, kind: AccountKind, activate = true): AccountRegistry {
  const validId = v.parse(idSchema, id);
  const current = readAccountRegistry();
  const existing = current.accounts.find((entry) => entry.id === validId);
  const updated: AccountRecord = {
    id: validId,
    kind: existing?.kind === "cloud" || kind === "cloud" ? "cloud" : "local",
    lastActiveAt: Date.now(),
  };
  const accounts = [...current.accounts.filter((entry) => entry.id !== validId), updated];
  return writeAccountRegistry({
    ...current,
    activeAccountId: activate ? validId : current.activeAccountId,
    accounts,
  });
}

export function setActiveAccount(id: string | null): AccountRegistry {
  const current = readAccountRegistry();
  const nextId = id === null ? null : v.parse(idSchema, id);
  if (nextId && !current.accounts.some((entry) => entry.id === nextId)) {
    throw new Error("登録されていないアカウントです");
  }
  const accounts = nextId
    ? current.accounts.map((entry) =>
        entry.id === nextId ? { ...entry, lastActiveAt: Date.now() } : entry,
      )
    : current.accounts;
  return writeAccountRegistry({
    ...current,
    activeAccountId: nextId,
    accounts,
  });
}

export function setPendingLogout(id: string | null): AccountRegistry {
  const current = readAccountRegistry();
  const nextId = id === null ? null : v.parse(idSchema, id);
  return writeAccountRegistry({
    ...current,
    pendingLogoutAccountId: nextId,
  });
}

export function removeAccountRecord(id: string): AccountRegistry {
  const validId = v.parse(idSchema, id);
  const current = readAccountRegistry();
  return writeAccountRegistry({
    v: 1,
    activeAccountId: current.activeAccountId === validId ? null : current.activeAccountId,
    pendingLogoutAccountId:
      current.pendingLogoutAccountId === validId ? null : current.pendingLogoutAccountId,
    accounts: current.accounts.filter((entry) => entry.id !== validId),
  });
}

export function clearAccountRegistry(): void {
  if (typeof localStorage !== "undefined") localStorage.removeItem(ACCOUNT_REGISTRY_KEY);
}

export async function deleteAllAccountStores(): Promise<void> {
  const names = await Dexie.getDatabaseNames();
  const targets = new Set<string>([LEGACY_DB_NAME]);
  for (const name of names) {
    if (name.startsWith(ACCOUNT_DB_PREFIX)) targets.add(name);
  }
  for (const entry of readAccountRegistry().accounts) {
    targets.add(accountDbName(entry.id));
  }
  await Promise.all(Array.from(targets, (name) => Dexie.delete(name)));
  clearAccountRegistry();
}
