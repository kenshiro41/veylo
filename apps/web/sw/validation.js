function cleanHeaders(headers, byteLength) {
  const next = new Headers(headers);
  next.delete("content-encoding");
  next.delete("transfer-encoding");
  next.delete("set-cookie");
  next.set("content-length", String(byteLength));
  return next;
}

function isValidBasicResponse(res) {
  return Boolean(
    res &&
    res.ok &&
    res.status === 200 &&
    !res.redirected &&
    (res.type === "basic" || res.type === "default"),
  );
}

function normalizeMime(contentType) {
  return (contentType || "").split(";", 1)[0].trim().toLowerCase();
}

function isValidContentType(pathname, contentType) {
  const mime = normalizeMime(contentType);
  if (pathname === "/") return mime === "text/html";
  if (mime === "text/html") return false;
  if (pathname.endsWith(".js")) {
    return (
      mime === "application/javascript" ||
      mime === "text/javascript" ||
      mime === "application/x-javascript"
    );
  }
  if (pathname.endsWith(".css")) return mime === "text/css";
  if (pathname.endsWith(".woff2")) {
    return (
      mime === "font/woff2" ||
      mime === "application/font-woff2" ||
      mime === "application/octet-stream"
    );
  }
  if (pathname.endsWith(".svg")) return mime === "image/svg+xml";
  if (pathname.endsWith(".webmanifest")) {
    return mime === "application/manifest+json" || mime === "application/json";
  }
  if (pathname.endsWith(".txt")) return mime === "text/plain";
  return true;
}

async function sha256Base64(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let binary = "";
  for (let i = 0; i < view.length; i++) binary += String.fromCharCode(view[i]);
  return btoa(binary);
}

function matchesExpectedGeneration(text, expected) {
  const escaped = expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const first = new RegExp(
    "<meta\\s+[^>]*name=[\"']veylo-generation[\"'][^>]*content=[\"']" + escaped + "[\"'][^>]*>",
    "i",
  );
  const second = new RegExp(
    "<meta\\s+[^>]*content=[\"']" + escaped + "[\"'][^>]*name=[\"']veylo-generation[\"'][^>]*>",
    "i",
  );
  return first.test(text) || second.test(text);
}

async function validateInlineScripts(text) {
  const inlineBodies = [];
  for (const match of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    if (match[1]) inlineBodies.push(match[1]);
  }
  if (inlineBodies.length !== INLINE_SCRIPT_HASHES.length) return "HTML_INLINE_SCRIPT_COUNT";
  const encoder = new TextEncoder();
  for (let i = 0; i < inlineBodies.length; i++) {
    if ((await sha256Base64(encoder.encode(inlineBodies[i]))) !== INLINE_SCRIPT_HASHES[i]) {
      return "HTML_INLINE_SCRIPT_HASH";
    }
  }
  return null;
}

async function validateHtml(text) {
  if (!/<!doctype\s+html/i.test(text) || !/<\/html>/i.test(text)) return "HTML_INVALID_DOCUMENT";
  if (EXPECTED_META_GENERATION && !matchesExpectedGeneration(text, EXPECTED_META_GENERATION)) {
    return "HTML_GENERATION_MISMATCH";
  }
  for (const ref of SHELL_ASSETS) {
    if (!text.includes(ref)) return "HTML_MISSING_SHELL_ASSET";
  }
  for (const match of text.matchAll(/\b(?:src|href)=["'](\/assets\/[^"'?#]+)["']/gi)) {
    if (match[1] && !ASSET_SET.has(match[1]) && !OPTIONAL_ASSET_SET.has(match[1])) {
      return "HTML_UNKNOWN_ASSET_REF";
    }
  }
  return validateInlineScripts(text);
}
