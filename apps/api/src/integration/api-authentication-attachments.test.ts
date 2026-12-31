import { vi, expect, it } from "vite-plus/test";
import { encryptedItem } from "../../../../tests/fixtures/encrypted";
import {
  storedFile,
  registerFixtureHooks,
  accounts,
  bundle,
  userId,
  files,
  call,
  result,
} from "./api.fixture";

vi.mock("@veylo/db", async () => (await import("./api-mocks")).repositories);
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);

registerFixtureHooks();

it.for([
  ["SESSION_EXPIRED", 401],
  ["REAUTH_REQUIRED", 403],
] as const)(
  "reports %s when authorization expires before attachment storage",
  async ([error, status]) => {
    const item = encryptedItem({ vaultId: bundle.vaults[0].id });
    const asset = {
      id: item.id,
      vaultId: item.vaultId,
      keyVersion: 1,
      wrappedKey: item.wrappedKey,
      content: item.content,
    };
    accounts.attachmentForUpload.mockRejectedValueOnce(new Error(error));
    expect(await result(await call(`/files/${asset.id}`, asset, "PUT"))).toStrictEqual({
      status,
      body: { error },
    });
    expect(files.put).not.toHaveBeenCalled();
  },
);

it("accepts an identical concurrently registered attachment and preserves its R2 object", async () => {
  const item = encryptedItem({ vaultId: bundle.vaults[0].id });
  const asset = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: 1,
    wrappedKey: item.wrappedKey,
    content: item.content,
  };
  const objectKey = `${userId}/${item.id}`;
  accounts.attachment.mockResolvedValue({ vaultId: item.vaultId, objectKey });
  accounts.addAttachment.mockResolvedValueOnce({ meta: { changes: 0 } });
  files.get.mockResolvedValue(storedFile(JSON.stringify(asset)));
  expect((await call(`/files/${item.id}`, asset, "PUT")).status).toBe(200);
  expect(files.put).not.toHaveBeenCalled();
  expect(files.delete).not.toHaveBeenCalled();
});
