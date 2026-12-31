import { expect, it } from "vite-plus/test";
import {
  createOobApprovalPayload,
  formatOobApprovalPayload,
  parseOobApprovalPayload,
} from "./device-approval-payload.client";

const origin = "https://veylo.example";

it("round-trips one payload across QR and link transports", () => {
  const payload = createOobApprovalPayload();
  expect(parseOobApprovalPayload(origin, formatOobApprovalPayload(origin, payload))).toStrictEqual(
    payload,
  );
});

it("rejects wrong origins, paths, versions, URL parameters and malformed secrets", () => {
  const link = formatOobApprovalPayload(origin, createOobApprovalPayload());
  for (const input of [
    link.replace(origin, "https://other.example"),
    link.replace("/device-approval", "/"),
    link.replace("#v2.", "#v1."),
    link.replace("#", "?x=1#"),
    `${link}=`,
    `${link.slice(0, -1)}9`,
    `${link}.extra`,
  ]) {
    expect(parseOobApprovalPayload(origin, input)).toBeUndefined();
  }
});
