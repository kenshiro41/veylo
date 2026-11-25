import { Button } from "@astryxdesign/core/Button";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@veylo/api-client";
import { computeDeviceFingerprint } from "@veylo/crypto";
import { type Device, formatVerificationCode } from "@veylo/shared";
import { type ChangeEvent, useEffect, useState } from "react";
import { approveDevice, rejectDevice, useVault } from "../../application/vault.client";
import { Icon } from "../icon";
import { queryKeys } from "../query-client";
import { useAsyncAction } from "../hooks/use-async-action";

type VerificationState =
  | { status: "missing-keys" }
  | { status: "computing" }
  | { status: "mismatch" }
  | { status: "ready"; fingerprint: string; code: string };

async function resolveDeviceVerification(
  target: Device,
  isActive: () => boolean,
  setState: (next: VerificationState) => void,
) {
  if (!target.keyFingerprint || !target.signPublicKey || !target.encryptPublicKey) return;
  try {
    const computed = await computeDeviceFingerprint(
      target.id,
      target.signPublicKey,
      target.encryptPublicKey,
    );
    if (!isActive()) return;
    if (computed !== target.keyFingerprint) setState({ status: "mismatch" });
    else
      setState({
        status: "ready",
        fingerprint: computed,
        code: formatVerificationCode(computed),
      });
  } catch {
    if (isActive()) setState({ status: "mismatch" });
  }
}

function useComputedDeviceVerification(target: Device): VerificationState {
  const hasEnrolledKeys = Boolean(
    target.keyFingerprint && target.signPublicKey && target.encryptPublicKey,
  );
  const [state, setState] = useState<VerificationState>(() =>
    hasEnrolledKeys ? { status: "computing" } : { status: "missing-keys" },
  );

  useEffect(() => {
    if (!target.keyFingerprint || !target.signPublicKey || !target.encryptPublicKey) return;
    let active = true;
    resolveDeviceVerification(target, () => active, setState).catch(() => {});
    return () => {
      active = false;
    };
  }, [target]);

  return state;
}

function usePendingDeviceReview(target: Device, onCompleted: (message: string) => void) {
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const queryClient = useQueryClient();
  const verification = useComputedDeviceVerification(target);
  const [confirmed, setConfirmed] = useState(false);
  const { busy, perform } = useAsyncAction();

  const refreshCaches = async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.devices(userId, deviceId) });
    await queryClient.invalidateQueries({
      queryKey: queryKeys.deviceSettings(userId, deviceId),
      refetchType: "active",
    });
  };

  const runDecision = (action: () => Promise<void>, successMessage: string) =>
    perform(async () => {
      try {
        await action();
        await refreshCaches();
        onCompleted(successMessage);
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.status === 409))
          await refreshCaches();
        throw error;
      }
    });

  const approve = () =>
    runDecision(() => {
      if (verification.status === "ready")
        return approveDevice(target, verification.code, verification.fingerprint);
      if (verification.status === "missing-keys")
        throw new Error("承認対象端末の公開鍵が登録されていません");
      throw new Error("承認対象端末の公開鍵とフィンガープリントが一致しません");
    }, "端末を承認しました");

  const reject = () => runDecision(() => rejectDevice(target.id), "端末の承認を拒否しました");

  const toggleConfirmed = (e: ChangeEvent<HTMLInputElement>) => setConfirmed(e.target.checked);
  return { verification, confirmed, busy, approve, reject, toggleConfirmed };
}

function verificationErrorMessage(status: VerificationState["status"]) {
  if (status === "missing-keys") return "承認対象端末の公開鍵が登録されていません";
  if (status === "mismatch") return "承認対象端末の公開鍵とフィンガープリントが一致しません";
  return;
}

export function PendingDeviceReview({
  target,
  onCompleted,
}: {
  target: Device;
  onCompleted: (message: string) => void;
}) {
  const { verification, confirmed, busy, approve, reject, toggleConfirmed } =
    usePendingDeviceReview(target, onCompleted);
  const invalidMessage = verificationErrorMessage(verification.status);
  const computing = verification.status === "computing";
  const displayCode = verification.status === "ready" ? verification.code : "";

  return (
    <>
      <div className="device-row">
        <span className="device-icon">
          <Icon name="shield" />
        </span>
        <div>
          <strong>{target.name}</strong>
          <small>
            {target.id.slice(0, 8)} · {new Date(target.createdAt).toLocaleString("ja-JP")}
          </small>
        </div>
      </div>
      {invalidMessage ? (
        <p className="notice" role="alert">
          {invalidMessage}
        </p>
      ) : (
        <>
          <p>新しい端末に表示されているコードと一致することを確認してください。</p>
          <code className="verification-code" aria-label="照合用確認コード">
            {computing ? "計算しています…" : displayCode}
          </code>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={toggleConfirmed}
              disabled={busy || computing}
            />
            <span>新しい端末に表示されている確認コードと一致することを確認しました</span>
          </label>
        </>
      )}
      <div className="modal-actions">
        <Button
          label="パスキーで確認して承認"
          variant="primary"
          isLoading={busy}
          isDisabled={!confirmed || Boolean(invalidMessage) || computing}
          onClick={approve}
        />
        <Button label="拒否" isLoading={busy} onClick={reject} />
      </div>
    </>
  );
}
