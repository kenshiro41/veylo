import {
  Dialog as AriakitDialog,
  DialogDismiss,
  DialogHeading,
  FocusTrapRegion,
} from "@ariakit/react";
import {
  type ChangeEvent,
  type ComponentProps,
  type CSSProperties,
  type Dispatch,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  type SetStateAction,
  type WheelEvent,
  useRef,
  useState,
} from "react";
import {
  AVATAR_ZOOM_STEP,
  type AvatarCrop,
  type AvatarImageSize,
  DEFAULT_AVATAR_CROP,
  getAvatarCropImageStyle,
  MAX_AVATAR_ZOOM,
  MIN_AVATAR_ZOOM,
  panAvatarCrop,
  zoomAvatarCrop,
} from "@/application/account/avatar-crop";
import { type AvatarCropSource } from "@/application/account/avatar-image.client";
import { Button } from "@/ui/primitives/button.client";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/devices/avatar-crop-dialog.module.css";

type PointerPoint = { x: number; y: number };
type CropSetter = Dispatch<SetStateAction<AvatarCrop>>;

const KEY_PAN_STEP = 0.05;
const KEY_PAN_LARGE_STEP = 0.15;
const KEY_ZOOM_STEP = 0.1;

function resolvePortalElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLElement>(".app") ?? document.body;
}

function getStageSize(stage: HTMLButtonElement | null): { width: number; height: number } {
  if (!stage) return { width: 1, height: 1 };
  const rect = stage.getBoundingClientRect();
  return { width: Math.max(rect.width, 1), height: Math.max(rect.height, 1) };
}

function pointerPanDelta(
  previous: PointerPoint,
  current: PointerPoint,
  stage: HTMLButtonElement | null,
): PointerPoint {
  const bounds = getStageSize(stage);
  return {
    x: (current.x - previous.x) / bounds.width,
    y: (current.y - previous.y) / bounds.height,
  };
}

function pointDistance(first: PointerPoint, second: PointerPoint): number {
  return Math.hypot(second.x - first.x, second.y - first.y);
}

function pointMidpoint(first: PointerPoint, second: PointerPoint): PointerPoint {
  return { x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 };
}

function pinchDelta(
  previous: Map<number, PointerPoint>,
  current: Map<number, PointerPoint>,
  stage: HTMLButtonElement | null,
): { ratio: number; pan: PointerPoint } | null {
  if (previous.size !== 2 || current.size !== 2) return null;
  const [oldFirst, oldSecond] = [...previous.values()];
  const [newFirst, newSecond] = [...current.values()];
  const oldDistance = pointDistance(oldFirst, oldSecond);
  const newDistance = pointDistance(newFirst, newSecond);
  const ratio = oldDistance > 0 ? newDistance / oldDistance : 1;
  const pan = pointerPanDelta(
    pointMidpoint(oldFirst, oldSecond),
    pointMidpoint(newFirst, newSecond),
    stage,
  );
  return { ratio, pan };
}

function useStagePointerHandlers(size: AvatarImageSize, busy: boolean, setCrop: CropSetter) {
  const stageRef = useRef<HTMLButtonElement>(null);
  const pointers = useRef(new Map<number, PointerPoint>());

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (busy) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 合成 PointerEvent ではアクティブなポインタがなく capture できない場合がある。
    }
  };

  const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    if (busy) return;
    const previousPoint = pointers.current.get(event.pointerId);
    if (!previousPoint) return;
    const previous = new Map(pointers.current);
    const currentPoint = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, currentPoint);
    if (pointers.current.size === 1) {
      setCrop((current) =>
        panAvatarCrop(
          size,
          current,
          pointerPanDelta(previousPoint, currentPoint, stageRef.current),
        ),
      );
      return;
    }
    if (pointers.current.size !== 2) return;
    const pinch = pinchDelta(previous, pointers.current, stageRef.current);
    if (!pinch) return;
    setCrop((current) =>
      panAvatarCrop(size, zoomAvatarCrop(size, current, current.zoom * pinch.ratio), pinch.pan),
    );
  };

  const endPointer = (event: PointerEvent<HTMLButtonElement>) => {
    pointers.current.delete(event.pointerId);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return {
    stageRef,
    onPointerDown,
    onPointerMove,
    onPointerUp: endPointer,
    onPointerCancel: endPointer,
  };
}

function panDirectionForKey(key: string): PointerPoint | null {
  if (key === "ArrowLeft") return { x: -1, y: 0 };
  if (key === "ArrowRight") return { x: 1, y: 0 };
  if (key === "ArrowUp") return { x: 0, y: -1 };
  if (key === "ArrowDown") return { x: 0, y: 1 };
  return null;
}

function handleStageKeyDown(
  event: KeyboardEvent<HTMLButtonElement>,
  size: AvatarImageSize,
  busy: boolean,
  setCrop: CropSetter,
) {
  if (busy) return;
  const direction = panDirectionForKey(event.key);
  if (direction) {
    event.preventDefault();
    const step = event.shiftKey ? KEY_PAN_LARGE_STEP : KEY_PAN_STEP;
    setCrop((current) =>
      panAvatarCrop(size, current, { x: direction.x * step, y: direction.y * step }),
    );
    return;
  }
  if (event.key === "+" || event.key === "=") {
    event.preventDefault();
    setCrop((current) => zoomAvatarCrop(size, current, current.zoom + KEY_ZOOM_STEP));
    return;
  }
  if (event.key === "-" || event.key === "_") {
    event.preventDefault();
    setCrop((current) => zoomAvatarCrop(size, current, current.zoom - KEY_ZOOM_STEP));
    return;
  }
  if (event.key === "0") {
    event.preventDefault();
    setCrop(DEFAULT_AVATAR_CROP);
  }
}

function AvatarCropHeading({ children, ...props }: ComponentProps<"h2">) {
  return <h2 {...props}>{children}</h2>;
}

function AvatarCropHeader({ busy }: { busy: boolean }) {
  return (
    <div className={styles.heading}>
      <DialogHeading render={<AvatarCropHeading />}>アバターを調整</DialogHeading>
      <DialogDismiss disabled={busy} render={<IconButton name="close" label="閉じる" />} />
    </div>
  );
}

function AvatarCropStage({
  source,
  imageStyle,
  stageRef,
  onKeyDown,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onWheel,
}: {
  source: AvatarCropSource;
  imageStyle: CSSProperties;
  stageRef: RefObject<HTMLButtonElement | null>;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  onPointerDown: (event: PointerEvent<HTMLButtonElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLButtonElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLButtonElement>) => void;
  onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => void;
  onWheel: (event: WheelEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      ref={stageRef}
      type="button"
      className={styles.stage}
      data-testid="avatar-crop-stage"
      aria-label="アバターの切り抜き位置と拡大率を調整"
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onWheel={onWheel}
    >
      <img
        src={source.previewUrl}
        alt=""
        draggable={false}
        className={styles.cropImage}
        style={imageStyle}
        data-testid="avatar-crop-stage-image"
      />
      <span className={styles.cropMask} aria-hidden="true">
        <span className={styles.cropCircle} />
      </span>
    </button>
  );
}

function AvatarCropControls({
  crop,
  busy,
  previewUrl,
  imageStyle,
  onZoomOut,
  onZoomIn,
  onZoomChange,
  onReset,
}: {
  crop: AvatarCrop;
  busy: boolean;
  previewUrl: string;
  imageStyle: CSSProperties;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onZoomChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onReset: () => void;
}) {
  const atMinZoom = crop.zoom <= MIN_AVATAR_ZOOM;
  const atMaxZoom = crop.zoom >= MAX_AVATAR_ZOOM;
  return (
    <div className={styles.previewRow}>
      <div className={styles.previewFrame} data-testid="avatar-crop-preview">
        <img
          src={previewUrl}
          alt=""
          draggable={false}
          className={styles.cropImage}
          style={imageStyle}
          data-testid="avatar-crop-preview-image"
        />
      </div>
      <div className={styles.zoomControls}>
        <IconButton name="zoomOut" label="縮小" disabled={busy || atMinZoom} onClick={onZoomOut} />
        <input
          className={styles.zoomSlider}
          type="range"
          min={MIN_AVATAR_ZOOM}
          max={MAX_AVATAR_ZOOM}
          step={AVATAR_ZOOM_STEP}
          value={crop.zoom}
          aria-label="拡大率"
          disabled={busy}
          onChange={onZoomChange}
        />
        <IconButton name="zoomIn" label="拡大" disabled={busy || atMaxZoom} onClick={onZoomIn} />
        <Button label="リセット" size="sm" disabled={busy} onClick={onReset} />
      </div>
    </div>
  );
}

function AvatarCropActions({
  busy,
  onCancel,
  onConfirm,
}: {
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className={styles.actions}>
      <Button label="キャンセル" disabled={busy} onClick={onCancel} />
      <Button label="保存" variant="primary" busy={busy} onClick={onConfirm} />
    </div>
  );
}

function useAvatarCropActions(size: AvatarImageSize, busy: boolean, setCrop: CropSetter) {
  const zoomBy = (delta: number) =>
    setCrop((current) => zoomAvatarCrop(size, current, current.zoom + delta));
  const zoomOut = () => zoomBy(-KEY_ZOOM_STEP);
  const zoomIn = () => zoomBy(KEY_ZOOM_STEP);
  const zoomChange = (event: ChangeEvent<HTMLInputElement>) =>
    setCrop((current) => zoomAvatarCrop(size, current, Number(event.target.value)));
  const reset = () => setCrop(DEFAULT_AVATAR_CROP);
  const stageKeyDown = (event: KeyboardEvent<HTMLButtonElement>) =>
    handleStageKeyDown(event, size, busy, setCrop);
  const wheel = (event: WheelEvent<HTMLButtonElement>) => {
    if (busy) return;
    event.preventDefault();
    const direction = event.deltaY < 0 ? 1 : -1;
    setCrop((current) => zoomAvatarCrop(size, current, current.zoom + direction * KEY_ZOOM_STEP));
  };
  return { zoomOut, zoomIn, zoomChange, reset, stageKeyDown, wheel };
}

function useConfirmCrop(busy: boolean, crop: AvatarCrop, onConfirm: (crop: AvatarCrop) => void) {
  return () => {
    if (!busy) onConfirm(crop);
  };
}

export function AvatarCropDialog({
  source,
  busy,
  finalFocus,
  onCancel,
  onConfirm,
}: {
  source: AvatarCropSource;
  busy: boolean;
  finalFocus?: HTMLElement | null;
  onCancel: () => void;
  onConfirm: (crop: AvatarCrop) => void;
}) {
  const [portalElement] = useState<HTMLElement | null>(resolvePortalElement);
  const size: AvatarImageSize = { width: source.width, height: source.height };
  const [crop, setCrop] = useState<AvatarCrop>(DEFAULT_AVATAR_CROP);
  const pointer = useStagePointerHandlers(size, busy, setCrop);
  const { zoomOut, zoomIn, zoomChange, reset, stageKeyDown, wheel } = useAvatarCropActions(
    size,
    busy,
    setCrop,
  );
  const imageStyle = getAvatarCropImageStyle(size, crop);
  const confirm = useConfirmCrop(busy, crop, onConfirm);
  const closeHandler = busy ? undefined : onCancel;
  const backdrop = <div className={styles.backdrop} />;
  return (
    <AriakitDialog
      open
      modal
      aria-modal="true"
      portal={portalElement !== null}
      portalElement={portalElement}
      finalFocus={finalFocus}
      onClose={closeHandler}
      hideOnEscape={busy ? false : undefined}
      hideOnInteractOutside={busy ? false : undefined}
      backdrop={backdrop}
      className={styles.dialog}
    >
      <FocusTrapRegion enabled>
        <AvatarCropHeader busy={busy} />
        <AvatarCropStage
          source={source}
          imageStyle={imageStyle}
          stageRef={pointer.stageRef}
          onKeyDown={stageKeyDown}
          onPointerDown={pointer.onPointerDown}
          onPointerMove={pointer.onPointerMove}
          onPointerUp={pointer.onPointerUp}
          onPointerCancel={pointer.onPointerCancel}
          onWheel={wheel}
        />
        <AvatarCropControls
          crop={crop}
          busy={busy}
          previewUrl={source.previewUrl}
          imageStyle={imageStyle}
          onZoomOut={zoomOut}
          onZoomIn={zoomIn}
          onZoomChange={zoomChange}
          onReset={reset}
        />
        <AvatarCropActions busy={busy} onCancel={onCancel} onConfirm={confirm} />
      </FocusTrapRegion>
    </AriakitDialog>
  );
}
