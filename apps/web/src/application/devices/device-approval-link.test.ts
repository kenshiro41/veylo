import { expect, it, vi } from "vite-plus/test";
import {
  createOobApprovalPayload,
  formatOobApprovalPayload,
} from "@/application/devices/device-approval-payload.client";
import { receiveOobApprovalLink } from "./device-approval-link.client";

const origin = "https://veylo.example";

function browser(href: string) {
  return {
    location: { origin, pathname: new URL(href).pathname, href, replace: vi.fn() },
    history: { replaceState: vi.fn() },
  };
}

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
