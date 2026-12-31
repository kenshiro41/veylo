import { useSelector } from "@tanstack/react-store";
import { useEffect, useRef, useState } from "react";
import {
  incomingApproval,
  receiveApprovalPayload,
} from "@/application/devices/approval-secret.client";
import { useVault } from "@/application/vault.client";
import { Button } from "@/ui/primitives/button.client";
import { Notice } from "@/ui/primitives/notice.client";
import { OobApprovalReview } from "./oob-approval-review.client";

function useApprovalCamera() {
  const video = useRef<HTMLVideoElement>(null);
  const owner = useRef<AbortController | null>(null);
  const [scanning, setScanning] = useState(false);
  const requestId = useRef<string | undefined>(undefined);
  const [selectedId, setSelectedId] = useState<string>();
  const received = useSelector(incomingApproval.store, (value) => value?.payload.requestId);
  const active = received && received === selectedId ? received : undefined;
  const [error, setError] = useState("");
  const stop = () => {
    owner.current?.abort();
    owner.current = null;
    setScanning(false);
    if (requestId.current) incomingApproval.clear(requestId.current);
    requestId.current = undefined;
    setSelectedId(undefined);
  };
  useEffect(() => {
    const onLock = () => {
      owner.current?.abort();
      owner.current = null;
      setScanning(false);
      if (requestId.current) incomingApproval.clear(requestId.current);
      requestId.current = undefined;
      setSelectedId(undefined);
    };
    window.addEventListener("veylo:locked", onLock);
    return () => {
      window.removeEventListener("veylo:locked", onLock);
      owner.current?.abort();
      if (requestId.current) incomingApproval.clear(requestId.current);
    };
  }, []);
  const start = async () => {
    if (owner.current || !video.current) return;
    const operation = new AbortController();
    owner.current = operation;
    setError("");
    setScanning(true);
    try {
      const { scanApprovalCamera } =
        await import("@/application/devices/device-approval-camera.client");
      operation.signal.throwIfAborted();
      const result = await scanApprovalCamera(video.current, operation.signal);
      if (owner.current === operation && !operation.signal.aborted) {
        requestId.current = result.requestId;
        receiveApprovalPayload(result);
        setSelectedId(result.requestId);
      }
    } catch {
      if (!operation.signal.aborted) {
        setError("カメラで読み取れませんでした。承認リンクを使用できます。");
      }
    } finally {
      if (owner.current === operation) {
        owner.current = null;
        setScanning(false);
      }
    }
  };
  return { video, active, scanning, error, start, stop };
}

function ApprovalCameraContent() {
  const { video, active, scanning, error, start, stop } = useApprovalCamera();
  if (active) return <OobApprovalReview requestId={active} close={stop} />;
  return (
    <>
      <video
        ref={video}
        autoPlay
        muted
        playsInline
        hidden={!scanning}
        aria-label="承認QRコードの読み取り"
      />
      {scanning ? (
        <Button label="読み取りを停止" onClick={stop} />
      ) : (
        <Button label="承認QRコードを読み取る" onClick={start} />
      )}
      {error && <Notice variant="error">{error}</Notice>}
    </>
  );
}

export function ApprovalCamera() {
  const userId = useVault((state) => state.session?.userId);
  const deviceId = useVault((state) => state.session?.deviceId);
  const phase = useVault((state) => state.phase);
  if (!userId || !deviceId || phase !== "open") return null;
  return <ApprovalCameraContent key={`${userId}:${deviceId}`} />;
}
