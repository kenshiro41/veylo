import * as v from "valibot";
import {
  approvalBytesSchema,
  PQ_REVIEW,
  PQ_SUITE,
  deviceKeyGrantSchema,
  deviceEncryptionKeySchema,
  devicePublicKeySchema,
  idSchema,
  keyResponseSchema,
  oobApprovalRequestSchema,
  type DeviceKeyGrant,
  type KeyResponse,
  type OobApprovalRequest,
} from "@veylo/shared";
import { checkedStrictObject } from "@veylo/shared/validation";
import { decode, encode, encoder } from "./primitives";

const domain = PQ_REVIEW ? "veylo:device-approval:" + PQ_SUITE : "veylo:device-approval";
type Purpose = "request" | "confirmation";

const approverSchema = checkedStrictObject({
  id: idSchema,
  signPublicKey: devicePublicKeySchema,
  encryptPublicKey: deviceEncryptionKeySchema,
  keyFingerprint: approvalBytesSchema,
});

type Confirmation = {
  request: OobApprovalRequest;
  approver: v.InferOutput<typeof approverSchema>;
  grant: DeviceKeyGrant;
  keys: KeyResponse;
};

function requestTranscript(input: OobApprovalRequest) {
  const request = v.parse(oobApprovalRequestSchema, input);
  return [
    domain,
    request.version,
    request.method,
    request.requestId,
    request.userId,
    request.targetDeviceId,
    request.targetSignPublicKey,
    request.targetEncryptPublicKey,
    request.targetFingerprint,
    request.issuedAt,
    request.expiresAt,
  ];
}

function confirmationTranscript(input: Confirmation) {
  const { request } = input;
  const approver = v.parse(approverSchema, input.approver);
  const grant = v.parse(deviceKeyGrantSchema, input.grant);
  const keys = v.parse(keyResponseSchema, input.keys);
  if (
    approver.id === request.targetDeviceId ||
    grant.approverKind !== "device" ||
    grant.approverDeviceId !== approver.id ||
    grant.targetDeviceId !== request.targetDeviceId ||
    keys.bundle.id !== request.userId ||
    !keys.bundle.passkeyAccess ||
    (keys.bundle.passkeyAccess.keyVersion ?? 1) !== grant.accessKeyVersion
  ) {
    throw new Error("端末承認の対象または鍵世代が一致しません");
  }
  return [
    "veylo:device-approval-confirmation",
    2,
    requestTranscript(request),
    approver.id,
    approver.signPublicKey,
    approver.encryptPublicKey,
    approver.keyFingerprint,
    grant.accessKeyVersion,
    grant,
    keys,
  ];
}

async function deriveApprovalKey(secret: string, request: OobApprovalRequest, purpose: Purpose) {
  const raw = decode(v.parse(approvalBytesSchema, secret));
  try {
    const source = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: decode(request.requestId),
        info: encoder.encode(
          JSON.stringify([
            domain,
            2,
            "oob",
            purpose,
            request.userId,
            request.targetDeviceId,
            request.requestId,
          ]),
        ),
      },
      source,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign", "verify"],
    );
  } finally {
    raw.fill(0);
  }
}

function transcriptBytes(transcript: unknown[]) {
  return encoder.encode(JSON.stringify(transcript));
}

// These primitives authenticate transcripts only. Callers must still verify device
// fingerprints, signatures, trust pins, freshness and the active request state.
export async function signApprovalRequest(secret: string, request: OobApprovalRequest) {
  const transcript = transcriptBytes(requestTranscript(request));
  const key = await deriveApprovalKey(secret, request, "request");
  return encode(new Uint8Array(await crypto.subtle.sign("HMAC", key, transcript)));
}

export async function verifyApprovalRequestMac(
  secret: string,
  request: OobApprovalRequest,
  mac: string,
) {
  const transcript = transcriptBytes(requestTranscript(request));
  const key = await deriveApprovalKey(secret, request, "request");
  return crypto.subtle.verify("HMAC", key, decode(v.parse(approvalBytesSchema, mac)), transcript);
}

export async function signApprovalConfirmation(secret: string, input: Confirmation) {
  const transcript = transcriptBytes(confirmationTranscript(input));
  const key = await deriveApprovalKey(secret, input.request, "confirmation");
  return encode(new Uint8Array(await crypto.subtle.sign("HMAC", key, transcript)));
}

export async function verifyApprovalConfirmationMac(
  secret: string,
  input: Confirmation,
  mac: string,
) {
  const transcript = transcriptBytes(confirmationTranscript(input));
  const key = await deriveApprovalKey(secret, input.request, "confirmation");
  return crypto.subtle.verify("HMAC", key, decode(v.parse(approvalBytesSchema, mac)), transcript);
}
