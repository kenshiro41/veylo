import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { workspaceGrantSessionDeviceId } from "@/application/workspaces/workspace-grant-claim.client";
import { responseMayHaveBeenLost } from "@/application/workspaces/workspace-publication.client";
import { ApiError } from "@veylo/api-client";

afterEach(() => vi.unstubAllGlobals());

describe("workspace publication and grant helpers", () => {
  it("classifies retryable lost responses while preserving ordinary failures", () => {
    expect(responseMayHaveBeenLost(new TypeError("network"))).toBe(true);
    expect(responseMayHaveBeenLost(new ApiError(408, {}))).toBe(true);
    expect(responseMayHaveBeenLost(new ApiError(503, {}))).toBe(true);
    expect(responseMayHaveBeenLost(new ApiError(409, {}))).toBe(false);
    expect(responseMayHaveBeenLost(new Error("ordinary"))).toBe(false);
  });

  it("only exposes an approved online session device for grant claims", () => {
    vi.stubGlobal("navigator", { onLine: true });
    expect(workspaceGrantSessionDeviceId({ approved: true, deviceId: "d1" })).toBe("d1");
    expect(workspaceGrantSessionDeviceId({ approved: false, deviceId: "d1" })).toBeUndefined();
    vi.stubGlobal("navigator", { onLine: false });
    expect(workspaceGrantSessionDeviceId({ approved: true, deviceId: "d1" })).toBeUndefined();
    expect(workspaceGrantSessionDeviceId(null)).toBeUndefined();
  });
});
