import * as qrModule from "qrcode-generator";

// The v2 ESM entry point exposes a named export, while the declaration still uses export =.
function hasQrCodeFactory(value: object): value is { qrcode: typeof qrModule.default } {
  return "qrcode" in value && typeof value.qrcode === "function";
}

export function createQrCodeDataUrl(payload: string): string {
  if (!hasQrCodeFactory(qrModule)) {
    throw new Error("qrcode-generator ESM export is unavailable");
  }
  const code = qrModule.qrcode(0, "M");
  code.addData(payload, "Byte");
  code.make();
  return code.createDataURL(5, 20);
}
