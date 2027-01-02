import { afterEach, expect, it, vi } from "vite-plus/test";
import { incomingApproval } from "@/application/devices/approval-secret.client";
import {
  createOobApprovalPayload,
  formatOobApprovalPayload,
} from "@/application/devices/device-approval-payload.client";
import {
  clearReceivedApprovalLink,
  installApprovalLinkBoundary,
  receiveOobApprovalLink,
  subscribeReceivedApprovalLink,
} from "./device-approval-link.client";

const origin = "https://veylo.example";

function browser(href: string) {
  return {
    location: { origin, pathname: new URL(href).pathname, href, replace: vi.fn() },
    history: { replaceState: vi.fn() },
  };
}

afterEach(() => {
  clearReceivedApprovalLink();
  incomingApproval.clear();
  vi.restoreAllMocks();
});

it("removes the secret-bearing URL before delivering the payload", () => {
  const payload = createOobApprovalPayload();
  const state = browser(formatOobApprovalPayload(origin, payload));
  expect(receiveOobApprovalLink(state.location, state.history)).toStrictEqual({
    status: "ready",
    payload,
  });
  expect(state.history.replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/");
  expect(state.location.replace).not.toHaveBeenCalled();
});

it("scrubs invalid approval links and ignores unrelated navigation", () => {
  const invalid = browser(`${origin}/device-approval#v2.invalid`);
  expect(receiveOobApprovalLink(invalid.location, invalid.history)).toStrictEqual({
    status: "invalid",
  });
  expect(invalid.history.replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/");
  const unrelated = browser(`${origin}/#page=note`);
  expect(receiveOobApprovalLink(unrelated.location, unrelated.history)).toStrictEqual({
    status: "ignored",
  });
  expect(unrelated.history.replaceState).not.toHaveBeenCalled();
});

it("blocks startup and never returns a secret when URL removal fails", () => {
  const state = browser(formatOobApprovalPayload(origin, createOobApprovalPayload()));
  state.history.replaceState.mockImplementation(() => {
    throw new Error("history unavailable");
  });
  expect(receiveOobApprovalLink(state.location, state.history)).toStrictEqual({
    status: "blocked",
  });
  expect(state.location.replace).toHaveBeenCalledExactlyOnceWith("/");
  state.location.replace.mockImplementation(() => {
    throw new Error("navigation unavailable");
  });
  expect(receiveOobApprovalLink(state.location, state.history)).toStrictEqual({
    status: "blocked",
  });
});

it("buffers an approval link until subscribed, delivers live hashchange links, and clears on pagehide", () => {
  const firstPayload = createOobApprovalPayload();
  const nav = browser(formatOobApprovalPayload(origin, firstPayload));
  const onBlocked = vi.fn();
  const isBlocked = installApprovalLinkBoundary(onBlocked, nav);
  expect(isBlocked()).toBe(false);
  expect(onBlocked).not.toHaveBeenCalled();

  const received: string[] = [];
  const unsubscribe = subscribeReceivedApprovalLink((id) => received.push(id));
  expect(received).toStrictEqual([firstPayload.requestId]);

  const secondPayload = createOobApprovalPayload();
  const secondHref = formatOobApprovalPayload(origin, secondPayload);
  nav.location.href = secondHref;
  nav.location.pathname = new URL(secondHref).pathname;
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  expect(received).toStrictEqual([firstPayload.requestId, secondPayload.requestId]);

  unsubscribe();
  window.dispatchEvent(new Event("pagehide"));
  expect(incomingApproval.current()).toBeUndefined();
});

it("blocks subsequent navigation events when scrubbing fails inside the boundary", () => {
  const payload = createOobApprovalPayload();
  const nav = browser(formatOobApprovalPayload(origin, payload));
  nav.history.replaceState.mockImplementation(() => {
    throw new Error("blocked");
  });
  const onBlocked = vi.fn();
  const isBlocked = installApprovalLinkBoundary(onBlocked, nav);
  expect(isBlocked()).toBe(true);
  expect(onBlocked).toHaveBeenCalledTimes(1);
  expect(nav.location.replace).toHaveBeenCalledExactlyOnceWith("/");

  const later = vi.fn();
  window.addEventListener("popstate", later, true);
  try {
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(later).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("popstate", later, true);
  }
});
