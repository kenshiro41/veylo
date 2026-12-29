import { devices, expect, type Page, test } from "@playwright/test";
import { chooseLocalVault, passkey, waitForEditor } from "../fixtures/browser/veylo.fixture";

function initWebCryptoPasskeyShim() {
  type StoredCred = {
    idBytes: Uint8Array<ArrayBuffer>;
    idB64Url: string;
    userId: Uint8Array<ArrayBuffer>;
    keyPair: CryptoKeyPair;
    spki: ArrayBuffer;
    prfSecret: Uint8Array<ArrayBuffer>;
    counter: number;
  };

  type SyntheticPublicKeyCredential = {
    id: string;
    rawId: ArrayBuffer;
    type: "public-key";
    authenticatorAttachment: "platform";
    response: Record<string, unknown>;
    getClientExtensionResults: () => Record<string, unknown>;
    toJSON?: () => Record<string, unknown>;
  };

  const credentials = new Map<string, StoredCred>();
  const encoder = new TextEncoder();

  const codec = {
    toBase64Url(bytes: Uint8Array): string {
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    },
    toArrayBuffer(source: BufferSource): Uint8Array<ArrayBuffer> {
      if (source instanceof ArrayBuffer) return new Uint8Array(source.slice(0));
      const view = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
      const copy = new Uint8Array(view.byteLength);
      copy.set(view);
      return copy;
    },
    toDerInt(raw: Uint8Array): Uint8Array<ArrayBuffer> {
      let start = 0;
      while (start < raw.length - 1 && raw[start] === 0) start++;
      const slice = raw.subarray(start);
      const needsPad = (slice[0] & 0x80) !== 0;
      const out = new Uint8Array((needsPad ? 1 : 0) + slice.length);
      if (needsPad) out.set(slice, 1);
      else out.set(slice, 0);
      return out;
    },
    p1363ToDer(sig: Uint8Array): Uint8Array<ArrayBuffer> {
      const r = codec.toDerInt(sig.subarray(0, 32));
      const s = codec.toDerInt(sig.subarray(32, 64));
      const len = 2 + r.length + 2 + s.length;
      const der = new Uint8Array(2 + len);
      der[0] = 0x30;
      der[1] = len;
      der[2] = 0x02;
      der[3] = r.length;
      der.set(r, 4);
      der[4 + r.length] = 0x02;
      der[5 + r.length] = s.length;
      der.set(s, 6 + r.length);
      return der;
    },
  };

  async function buildAuthData(rpId: string, counter: number): Promise<ArrayBuffer> {
    const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(rpId)));
    const data = new Uint8Array(37);
    data.set(rpIdHash, 0);
    data[32] = 0x05; // UP | UV
    new DataView(data.buffer).setUint32(33, counter, false);
    return data.buffer;
  }

  const fakePublicKeyCredential = Object.assign(function PublicKeyCredentialShim() {}, {
    isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
    isConditionalMediationAvailable: async () => false,
  });

  Object.defineProperty(window, "PublicKeyCredential", {
    configurable: true,
    writable: true,
    value: fakePublicKeyCredential,
  });

  const credentialsContainer: {
    create: (options?: CredentialCreationOptions) => Promise<SyntheticPublicKeyCredential>;
    get: (options?: CredentialRequestOptions) => Promise<SyntheticPublicKeyCredential>;
  } = {
    async create(options?: CredentialCreationOptions): Promise<SyntheticPublicKeyCredential> {
      const pub = options?.publicKey;
      if (!pub) throw new DOMException("Missing publicKey options", "NotSupportedError");
      const rpId = pub.rp.id ?? window.location.hostname;
      const challengeB64 = codec.toBase64Url(codec.toArrayBuffer(pub.challenge));
      const keyPair = await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign", "verify"],
      );
      const spki = await crypto.subtle.exportKey("spki", keyPair.publicKey);
      const idBytes = crypto.getRandomValues(new Uint8Array(32));
      const idB64Url = codec.toBase64Url(idBytes);
      const prfSecret = crypto.getRandomValues(new Uint8Array(32));
      const userId = codec.toArrayBuffer(pub.user.id);
      credentials.set(idB64Url, {
        idBytes,
        idB64Url,
        userId,
        keyPair,
        spki,
        prfSecret,
        counter: 0,
      });
      const clientDataBytes = encoder.encode(
        JSON.stringify({
          type: "webauthn.create",
          challenge: challengeB64,
          origin: window.location.origin,
        }),
      );
      const authData = await buildAuthData(rpId, 0);
      return {
        id: idB64Url,
        rawId: idBytes.buffer.slice(0),
        type: "public-key",
        authenticatorAttachment: "platform",
        response: {
          clientDataJSON: clientDataBytes.buffer.slice(0),
          attestationObject: authData,
          getAuthenticatorData: () => authData,
          getPublicKey: () => spki,
          getPublicKeyAlgorithm: () => -7,
          getTransports: () => ["internal"],
        },
        getClientExtensionResults: () => ({ prf: { enabled: true } }),
      };
    },

    async get(options?: CredentialRequestOptions): Promise<SyntheticPublicKeyCredential> {
      const pub = options?.publicKey;
      if (!pub) throw new DOMException("Missing publicKey options", "NotSupportedError");
      const rpId = pub.rpId ?? window.location.hostname;
      const allowed = (pub.allowCredentials ?? []).map((item) =>
        codec.toBase64Url(codec.toArrayBuffer(item.id)),
      );
      const matchedId =
        allowed.find((id) => credentials.has(id)) ?? credentials.keys().next().value;
      const entry = matchedId ? credentials.get(matchedId) : undefined;
      if (!entry) throw new DOMException("No matching passkey", "NotAllowedError");
      entry.counter += 1;
      const challengeB64 = codec.toBase64Url(codec.toArrayBuffer(pub.challenge));
      const authDataBuf = await buildAuthData(rpId, entry.counter);
      const authDataBytes = new Uint8Array(authDataBuf);
      const clientDataBytes = encoder.encode(
        JSON.stringify({
          type: "webauthn.get",
          challenge: challengeB64,
          origin: window.location.origin,
        }),
      );
      const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
      const signed = new Uint8Array(authDataBytes.length + clientHash.length);
      signed.set(authDataBytes, 0);
      signed.set(clientHash, authDataBytes.length);
      const rawSig = new Uint8Array(
        await crypto.subtle.sign(
          { name: "ECDSA", hash: "SHA-256" },
          entry.keyPair.privateKey,
          signed,
        ),
      );
      const derSig = codec.p1363ToDer(rawSig);
      const extensions = pub.extensions;
      const hasPrfEval = Boolean(extensions && "prf" in extensions && extensions.prf);
      return {
        id: entry.idB64Url,
        rawId: entry.idBytes.buffer.slice(0),
        type: "public-key",
        authenticatorAttachment: "platform",
        response: {
          clientDataJSON: clientDataBytes.buffer.slice(0),
          authenticatorData: authDataBuf,
          signature: derSig.buffer.slice(0),
          userHandle: entry.userId.buffer.slice(0),
        },
        getClientExtensionResults: () =>
          hasPrfEval ? { prf: { results: { first: entry.prfSecret.buffer.slice(0) } } } : {},
      };
    },
  };

  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: credentialsContainer,
  });
}

/**
 * Install an in-page WebCrypto ECDSA P-256 + PRF WebAuthn polyfill for engines without CDP
 * (WebKit / Firefox) so local vault setup and unlock exercise the exact production verification path.
 */
async function installWebCryptoPasskeyShim(page: Page) {
  await page.addInitScript(initWebCryptoPasskeyShim);
}

async function createLocalVaultCrossEngine(page: Page, browserName: string) {
  if (browserName === "chromium") {
    await page.goto("/");
    await passkey(page, true);
  } else {
    await installWebCryptoPasskeyShim(page);
    await page.goto("/");
  }
  await chooseLocalVault(page);
  await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
  await waitForEditor(page);
}

async function applySimulatedSafeArea(
  page: Page,
  insets: { top: number; right: number; bottom: number; left: number },
) {
  await page.evaluate((values) => {
    const style = document.documentElement.style;
    style.setProperty("--safe-area-top", `${values.top}px`);
    style.setProperty("--safe-area-right", `${values.right}px`);
    style.setProperty("--safe-area-bottom", `${values.bottom}px`);
    style.setProperty("--safe-area-left", `${values.left}px`);
  }, insets);
}

async function simulateVisualViewportShrink(
  page: Page,
  metrics: { offsetTop: number; offsetLeft: number; width: number; height: number; scale: number },
) {
  await page.evaluate((next) => {
    const vv = window.visualViewport;
    if (vv) {
      Object.defineProperties(vv, {
        offsetTop: { configurable: true, get: () => next.offsetTop },
        offsetLeft: { configurable: true, get: () => next.offsetLeft },
        width: { configurable: true, get: () => next.width },
        height: { configurable: true, get: () => next.height },
        scale: { configurable: true, get: () => next.scale },
      });
      vv.dispatchEvent(new Event("resize"));
      vv.dispatchEvent(new Event("scroll"));
    } else {
      const root = document.documentElement.style;
      root.setProperty("--vv-top", `${next.offsetTop}px`);
      root.setProperty("--vv-left", `${next.offsetLeft}px`);
      root.setProperty("--vv-width", `${next.width}px`);
      root.setProperty("--vv-height", `${next.height}px`);
      root.setProperty("--vv-scale", `${next.scale}`);
      root.setProperty("--vv-center-x", `${next.offsetLeft + next.width / 2}px`);
      root.setProperty("--vv-center-y", `${next.offsetTop + next.height / 2}px`);
      window.dispatchEvent(new Event("resize"));
    }
  }, metrics);
}

test.describe("Mobile Viewport / Safe Area / Dialog / Quick Open 共通契約", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });

  test("viewport-fit=cover を配信し、ユーザーズームを禁止せず、疑似 safe-area と visualViewport 縮小時に Gate・Topbar・Sidebar・Dialog・Quick Open が収まる", async ({
    page,
    browserName,
  }) => {
    if (browserName !== "chromium") {
      await installWebCryptoPasskeyShim(page);
    }
    await page.goto("/");

    const viewportContent = await page.locator('meta[name="viewport"]').getAttribute("content");
    expect(viewportContent).toContain("width=device-width");
    expect(viewportContent).toContain("initial-scale=1");
    expect(viewportContent).toContain("viewport-fit=cover");
    expect(viewportContent).toContain("interactive-widget=resizes-content");
    expect(viewportContent).not.toContain("user-scalable=no");
    expect(viewportContent).not.toContain("maximum-scale=1");

    // Gate screen safe-area verification (notch top 47px + home indicator bottom 34px).
    await applySimulatedSafeArea(page, { top: 47, right: 0, bottom: 34, left: 0 });
    const themeSwitchBox = await page
      .getByRole("button", { name: "テーマ切り替え", exact: true })
      .boundingBox();
    expect(themeSwitchBox?.y).toBeGreaterThanOrEqual(47);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);

    if (browserName === "chromium") {
      await passkey(page, true);
    }
    await chooseLocalVault(page);
    await expect(page.getByLabel("アカウント表示名（任意）")).toHaveCSS("font-size", "16px");
    await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
    await waitForEditor(page);

    await applySimulatedSafeArea(page, { top: 47, right: 0, bottom: 34, left: 0 });
    const topbar = page.getByTestId("topbar");
    const menuBtn = topbar.getByRole("button", { name: "メニュー", exact: true });
    const menuBox = await menuBtn.boundingBox();
    expect(menuBox?.y).toBeGreaterThanOrEqual(47);

    // Sidebar safe-area (top notch + bottom home indicator).
    await menuBtn.click();
    const sidebar = page.getByTestId("sidebar");
    await expect(sidebar).toBeVisible();
    await sidebar.getByRole("button", { name: "検索", exact: true }).click();
    const sidebarSearchInput = sidebar.getByRole("textbox", { name: "ページを検索" });
    await expect(sidebarSearchInput).toHaveCSS("font-size", "16px");
    const lockBtnBox = await sidebar
      .getByRole("button", { name: "ロック", exact: true })
      .boundingBox();
    expect((lockBtnBox?.y ?? 0) + (lockBtnBox?.height ?? 0)).toBeLessThanOrEqual(844 - 34 + 1);

    // Open Settings Dialog and simulate iOS-style visualViewport-only keyboard shrink (layout stays 844, visualViewport shrinks to 360 at offsetTop 60).
    await sidebar.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
    const settingsDialog = page.getByRole("dialog", { name: "設定とセキュリティ", exact: true });
    await expect(settingsDialog).toBeVisible();
    await simulateVisualViewportShrink(page, {
      offsetTop: 60,
      offsetLeft: 0,
      width: 390,
      height: 360,
      scale: 1,
    });
    await expect
      .poll(async () => {
        const box = await settingsDialog.boundingBox();
        if (!box) return false;
        return box.y >= 60 + 47 - 1 && box.y + box.height <= 60 + 360 - 34 + 2;
      })
      .toBe(true);
    await settingsDialog.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(settingsDialog).toBeHidden();

    // Quick Open Dialog within shrunk visualViewport + safe-area: input 16px, close button reachable, list scrollable.
    await topbar.getByRole("button", { name: "ページへ移動", exact: true }).click();
    const quickOpen = page.getByRole("dialog", { name: "ページへ移動" });
    await expect(quickOpen).toBeVisible();
    const quickInput = quickOpen.getByRole("combobox", { name: "移動先のページを検索" });
    await expect(quickInput).toHaveCSS("font-size", "16px");
    await expect
      .poll(async () => {
        const box = await quickOpen.boundingBox();
        if (!box) return false;
        return box.y >= 60 + 47 - 1 && box.y + box.height <= 60 + 360 - 34 + 2;
      })
      .toBe(true);
    await quickOpen.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(quickOpen).toBeHidden();

    // Landscape rotation with left/right notch safe-area (44px) and restored keyboard.
    await page.setViewportSize({ width: 844, height: 390 });
    await applySimulatedSafeArea(page, { top: 0, right: 44, bottom: 21, left: 44 });
    await simulateVisualViewportShrink(page, {
      offsetTop: 0,
      offsetLeft: 0,
      width: 844,
      height: 390,
      scale: 1,
    });
    const workspace = page.getByTestId("workspace");
    await expect(workspace).not.toHaveAttribute("data-virtual-keyboard");
    const menuTrigger = topbar.getByRole("button", { name: "メニュー", exact: true });
    await expect
      .poll(async () => (await menuTrigger.boundingBox())?.x ?? 0)
      .toBeGreaterThanOrEqual(44);
    const syncBtn = topbar.getByTestId("sync-status-button");
    await expect
      .poll(async () => {
        const box = await syncBtn.boundingBox();
        return box ? box.x + box.width : Infinity;
      })
      .toBeLessThanOrEqual(844 - 44 + 1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  test("モバイルエディタでキャレット最小スクロール・挿入メニューのVisual Viewportクランプ・ページ内検索の16pxフォントが成立する", async ({
    page,
    browserName,
  }) => {
    await createLocalVaultCrossEngine(page, browserName);
    await applySimulatedSafeArea(page, { top: 47, right: 0, bottom: 34, left: 0 });

    // Page search input prevents iOS auto-zoom (>= 16px).
    await page.getByRole("button", { name: "ページ内を検索", exact: true }).click();
    const pageSearchInput = page.getByRole("searchbox", { name: "ページ内を検索" });
    await expect(pageSearchInput).toBeVisible();
    await expect(pageSearchInput).toHaveCSS("font-size", "16px");
    await page.getByRole("button", { name: "ページ内検索を閉じる", exact: true }).click();

    const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
    await editor.click();
    await page.keyboard.press("End");
    for (let index = 1; index <= 18; index++) {
      await page.keyboard.press("Enter");
      await page.keyboard.insertText(`行${index}のテキスト`);
    }

    // Scroll back to top and confirm typing an already-visible top line causes zero jump.
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    const firstBlock = editor.locator(".bn-block-content").first();
    await firstBlock.click();
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await page.keyboard.insertText("A");
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
    const scrollAfterVisibleType = await page.evaluate(() => window.scrollY);
    expect(Math.abs(scrollAfterVisibleType - scrollBefore)).toBeLessThanOrEqual(2);

    // Open `+` insert menu from compact dock and verify search input is 16px and menu stays above dock.
    const dock = page.getByTestId("compact-editor-dock");
    await expect(dock).toBeVisible();
    await dock.getByRole("button", { name: "ブロックを追加", exact: true }).click();
    const insertSearch = page.getByRole("combobox", { name: "ブロックを検索" });
    await expect(insertSearch).toBeVisible();
    await expect(insertSearch).toHaveCSS("font-size", "16px");
    await expect
      .poll(() =>
        page.evaluate(() => {
          const menu = document.querySelector(".bn-suggestion-menu");
          const dockEl = document.querySelector('[data-testid="compact-editor-dock"]');
          if (!menu || !dockEl) return false;
          const menuRect = menu.getBoundingClientRect();
          const dockRect = dockEl.getBoundingClientRect();
          return menuRect.top >= 8 && menuRect.bottom <= dockRect.top + 1;
        }),
      )
      .toBe(true);
    await page.keyboard.press("Escape");
    await expect(insertSearch).toBeHidden();
  });

  test("日本語IME変換・確定・取消、リンク入力16px、ピンチズーム誤検知防止、ページ切替とフォーカス復帰が成立する", async ({
    page,
    browserName,
  }) => {
    await createLocalVaultCrossEngine(page, browserName);
    const workspace = page.getByTestId("workspace");
    const topbar = page.getByTestId("topbar");
    const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });

    // Pinch-zoom simulation (scale = 2, height = 422 -> normalized 844) must NOT trigger virtual keyboard mode.
    await simulateVisualViewportShrink(page, {
      offsetTop: 80,
      offsetLeft: 40,
      width: 195,
      height: 422,
      scale: 2,
    });
    await expect(workspace).not.toHaveAttribute("data-virtual-keyboard");
    await expect(topbar).toHaveCSS("position", "sticky");

    // Restore 1x scale.
    await simulateVisualViewportShrink(page, {
      offsetTop: 0,
      offsetLeft: 0,
      width: 390,
      height: 844,
      scale: 1,
    });

    // Quick Open IME composition guard: Escape/Enter during composition must not close or navigate.
    const quickOpenBtn = topbar.getByRole("button", { name: "ページへ移動", exact: true });
    await quickOpenBtn.click();
    const quickOpen = page.getByRole("dialog", { name: "ページへ移動" });
    const quickInput = quickOpen.getByRole("combobox", { name: "移動先のページを検索" });
    await expect(quickInput).toBeFocused();
    await quickInput.dispatchEvent("compositionstart");
    await quickInput.fill("へんかんちゅう");
    await page.keyboard.press("Escape");
    await expect(quickOpen).toBeVisible();
    // Cancel composition -> clear -> Escape closes Quick Open and restores focus to trigger.
    await quickInput.fill("");
    await quickInput.dispatchEvent("compositionend", { data: "" });
    await page.keyboard.press("Escape");
    await expect(quickOpen).toBeHidden();
    await expect(quickOpenBtn).toBeFocused();

    // Hardware keyboard / dock editing + Slash Menu IME guard on a fresh trailing paragraph.
    const lastParagraph = editor.locator(".bn-block-content p").last();
    await lastParagraph.click();
    await lastParagraph.evaluate((paragraph) => {
      const textNode = paragraph.firstChild;
      const selection = window.getSelection();
      if (!textNode || !selection) throw new Error("Missing last paragraph text node");
      const range = document.createRange();
      range.setStart(textNode, textNode.textContent?.length ?? 0);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    const slashListbox = page.getByRole("listbox", { name: "ブロックを挿入", exact: true });
    await expect(slashListbox).toBeVisible();
    await editor.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "み" }));
      const down = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      el.dispatchEvent(down);
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
    });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");

    // Insert text, select it, open link form popover and verify >= 16px input font-size on mobile.
    await page.keyboard.insertText("リンク対象");
    const linkTarget = editor.getByText("リンク対象", { exact: true });
    await expect(linkTarget).toBeVisible();
    await linkTarget.evaluate((el) => {
      const selection = window.getSelection();
      if (!selection) throw new Error("Missing selection");
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    const selectionToolbar = page.locator(".bn-formatting-toolbar");
    await expect(selectionToolbar).toBeVisible();
    await selectionToolbar.getByRole("button", { name: "リンク", exact: true }).click();
    const linkPopover = page.locator(".bn-form-popover");
    await expect(linkPopover).toBeVisible();
    const urlInput = linkPopover.getByPlaceholder("URLを編集");
    await expect(urlInput).toHaveCSS("font-size", "16px");
    await urlInput.fill("https://example.org/mobile");
    await urlInput.press("Enter");
    await expect(editor.getByRole("link", { name: "リンク対象", exact: true })).toHaveAttribute(
      "href",
      "https://example.org/mobile",
    );

    // Page switch via mobile sidebar drawer and return cleanly.
    await topbar.getByRole("button", { name: "メニュー", exact: true }).click();
    const sidebar = page.getByTestId("sidebar");
    await expect(sidebar).toBeVisible();
    await sidebar.getByRole("button", { name: "ページを追加", exact: true }).click();
    const closeDrawer = sidebar.getByRole("button", { name: "メニューを閉じる", exact: true });
    if (await closeDrawer.isVisible()) await closeDrawer.click();
    await expect(page.getByLabel("ページタイトル")).toHaveValue("無題のページ");

    // Switch back via Quick Open.
    await quickOpenBtn.click();
    await page.getByRole("combobox", { name: "移動先のページを検索" }).fill("使い方");
    await page
      .getByRole("option", { name: /使い方/ })
      .first()
      .click();
    await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
    await expect(editor.getByRole("link", { name: "リンク対象", exact: true })).toBeVisible();
  });
});

test.describe("Playwright WebKit iPhone standalone PWA シミュレーション", () => {
  const iPhone = devices["iPhone 14"];
  test.use({
    viewport: iPhone.viewport,
    userAgent: iPhone.userAgent,
    deviceScaleFactor: iPhone.deviceScaleFactor,
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });

  test("standalone display-mode でもエディタ・ドック・メニュー開閉・フォーカス復帰・オフライン編集が成立する", async ({
    page,
    context,
    browserName,
  }) => {
    await page.addInitScript(() => {
      const origMatchMedia = window.matchMedia.bind(window);
      window.matchMedia = (query: string) => {
        const mql = origMatchMedia(query);
        if (query === "(display-mode: standalone)") {
          Object.defineProperty(mql, "matches", { configurable: true, get: () => true });
        }
        return mql;
      };
    });

    await createLocalVaultCrossEngine(page, browserName);
    await applySimulatedSafeArea(page, { top: 47, right: 0, bottom: 34, left: 0 });

    const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
    await editor.locator(".bn-block-content").first().tap();
    const dock = page.getByTestId("compact-editor-dock");
    await expect(dock).toBeVisible();

    // Verify dock respects bottom safe-area (34px) + 4px padding = 38px bottom padding.
    await expect(dock).toHaveCSS("padding-bottom", "38px");

    await context.setOffline(true);
    try {
      await dock.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true }).tap();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await menu.getByRole("menuitem", { name: "複製", exact: true }).tap();
      await expect(menu).toBeHidden();
    } finally {
      await context.setOffline(false);
    }
  });
});
