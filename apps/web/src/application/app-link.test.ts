import { expect, it } from "vite-plus/test";
import { deviceApprovalHashPrefix, readAppLink } from "@/application/app-link.client";
import {
  invitationHashPrefix,
  parseWorkspaceInvitation,
} from "@/application/workspaces/workspace-invitation.client";

const VALID_ID = "0195a000-0000-7000-8000-000000000001";
const USER_ID = "0195a000-0000-7000-8000-000000000002";
const VALID_FP = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123456789_";
const VALID_NONCE = "0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef";

it("reads workspace invitation links and parses raw invitation codes", () => {
  const validCode = `${VALID_ID}.${VALID_FP}.${VALID_NONCE}`;
  const validUrl = new URL(`${location.origin}/${invitationHashPrefix}${validCode}`);
  expect(readAppLink(validUrl)).toStrictEqual({ kind: "workspace-invitation", code: validCode });

  // Raw code without URL
  expect(parseWorkspaceInvitation(`  ${validCode}  `)).toStrictEqual({
    id: VALID_ID,
    token: VALID_FP,
    secret: VALID_NONCE,
    code: validCode,
  });

  // Wrong origin, non-root pathname, query, or malformed code -> undefined
  expect(
    readAppLink(new URL(`https://other.example/${invitationHashPrefix}${validCode}`)),
  ).toBeUndefined();
  expect(
    parseWorkspaceInvitation(`${location.origin}/sub/${invitationHashPrefix}${validCode}`),
  ).toBeUndefined();
  expect(
    parseWorkspaceInvitation(`${location.origin}/?q=1${invitationHashPrefix}${validCode}`),
  ).toBeUndefined();
  expect(parseWorkspaceInvitation(`${validCode}.extra`)).toBeUndefined();
  expect(readAppLink(new URL(`${location.origin}/${invitationHashPrefix}bad`))).toBeUndefined();
});

it("reads device approval links by id, id.fingerprint, structured request, and rejects query or invalid formats", () => {
  expect(
    readAppLink(new URL(`${location.origin}/${deviceApprovalHashPrefix}${VALID_ID}`)),
  ).toStrictEqual({ kind: "device-approval", deviceId: VALID_ID });

  expect(
    readAppLink(new URL(`${location.origin}/${deviceApprovalHashPrefix}${VALID_ID}.${VALID_FP}`)),
  ).toStrictEqual({ kind: "device-approval", deviceId: VALID_ID });

  // Structured 4-part approval request: userId.deviceId.fingerprint.nonce
  const structured = `${USER_ID}.${VALID_ID}.${VALID_FP}.${VALID_NONCE}`;
  expect(
    readAppLink(new URL(`${location.origin}/${deviceApprovalHashPrefix}${structured}`)),
  ).toStrictEqual({ kind: "device-approval", deviceId: VALID_ID, request: structured });

  // Query string blocks device-approval hash
  expect(
    readAppLink(new URL(`${location.origin}/?foo=bar${deviceApprovalHashPrefix}${VALID_ID}`)),
  ).toBeUndefined();

  // Invalid device id, bad fingerprint, or unrelated hash
  expect(
    readAppLink(new URL(`${location.origin}/${deviceApprovalHashPrefix}not-a-uuid`)),
  ).toBeUndefined();
  expect(
    readAppLink(new URL(`${location.origin}/${deviceApprovalHashPrefix}${VALID_ID}.badfp`)),
  ).toBeUndefined();
  expect(readAppLink(new URL(`${location.origin}/#other`))).toBeUndefined();
});
