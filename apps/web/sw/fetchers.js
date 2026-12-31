async function fetchValidatedAssetOnce(pathname, cacheMode) {
  const res = await fetch(
    new Request(new URL(pathname, self.location.origin).href, { cache: cacheMode }),
  );
  return validateAssetResponse(pathname, res);
}

async function validateAssetResponse(pathname, res) {
  if (!isValidBasicResponse(res)) return null;
  if (!isValidContentType(pathname, res.headers.get("content-type"))) return null;
  const bytes = await res.arrayBuffer();
  const expected = ASSET_HASHES[pathname];
  if (!expected || (await sha256Base64(bytes)) !== expected) return null;
  return { pathname, bytes, headers: cleanHeaders(res.headers, bytes.byteLength) };
}

async function fetchValidatedAsset(pathname) {
  const isImmutable = pathname.startsWith("/assets/");
  const first = await fetchValidatedAssetOnce(pathname, isImmutable ? "default" : "reload");
  if (first) return first;
  if (isImmutable) {
    const retried = await fetchValidatedAssetOnce(pathname, "reload");
    if (retried) return retried;
  }
  throw new Error("ASSET_VALIDATION_FAILED:" + pathname);
}

async function fetchValidatedHtml() {
  // Fetch the versioned non-HTML shell asset so edge HTML rewrites (e.g. Cloudflare JSD/RUM) never alter precached bytes.
  const res = await fetch(
    new Request(new URL(SHELL_ASSET_PATH, self.location.origin).href, { cache: "reload" }),
  );
  if (!isValidBasicResponse(res)) throw new Error("HTML_FETCH_FAILED");
  if (!isValidContentType(SHELL_ASSET_PATH, res.headers.get("content-type"))) {
    throw new Error("HTML_TYPE_FAILED");
  }
  const bytes = await res.arrayBuffer();
  if ((await sha256Base64(bytes)) !== HTML_HASH) throw new Error("HTML_HASH_MISMATCH");
  const text = new TextDecoder().decode(bytes);
  const validationError = await validateHtml(text);
  if (validationError) throw new Error(validationError);
  const headers = cleanHeaders(res.headers, bytes.byteLength);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-cache");
  return { bytes, headers };
}

function createResponse(bytes, headers) {
  return new Response(bytes.slice(0), { status: 200, statusText: "OK", headers });
}

async function runBounded(items, limit, worker) {
  let index = 0;
  const runners = [];
  const count = Math.min(limit, items.length);
  for (let i = 0; i < count; i++) {
    runners.push(
      (async () => {
        while (index < items.length) {
          const current = index++;
          await worker(items[current]);
        }
      })(),
    );
  }
  try {
    await Promise.all(runners);
  } catch (error) {
    // Stop assigning work and drain pending writes before staging cleanup.
    index = items.length;
    await Promise.allSettled(runners);
    throw error;
  }
}
