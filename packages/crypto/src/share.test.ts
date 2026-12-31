import { expect, it } from "vite-plus/test";
import { decryptShare, encryptShare } from "./share";

it("共有ごとに鍵を分離し、別のリンクへの差し替えと改ざんを拒否する", async () => {
  const snapshot = { title: "非公開", blocks: ["本文".repeat(1000)] };
  const { id, fragment, envelope } = await encryptShare(snapshot);
  const other = await encryptShare(snapshot);
  expect(await decryptShare(id, fragment, envelope)).toStrictEqual(snapshot);
  await expect(decryptShare(id, other.fragment, envelope)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(decryptShare(other.id, fragment, envelope)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(
    decryptShare(id, fragment, { ...envelope, data: other.envelope.data }),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  await expect(decryptShare(id, "", envelope)).rejects.toThrow("共有鍵が不正です");
});
