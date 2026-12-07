import * as qrModule from "qrcode-generator";

export function createQrCodeDataUrl(payload: string): string {
  // v2 has a named ESM export, but upstream still declares a CommonJS export.
  // https://github.com/kazuhikoarase/qrcode-generator/issues/120
  if (!("qrcode" in qrModule) || typeof qrModule.qrcode !== "function") {
    throw new Error("qrcode-generator ESM export is unavailable");
  }
  const createQrCode = qrModule.qrcode as typeof import("qrcode-generator");
  const code = createQrCode(0, "M");
  code.addData(payload, "Byte");
  code.make();
  return code.createDataURL(5, 20);
}
