import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  type Challenge,
  type ChallengeView,
  TurnstileCoordinator,
} from "@/ui/account/turnstile-coordinator.client";
import { Button } from "@/ui/primitives/button.client";
import { Modal } from "@/ui/vault-dialog.client";
import { setTurnstileHandler } from "@veylo/api-client";
import { mountChallenge } from "./turnstile-frame.client";

function useTurnstileChallenge() {
  const [view, setView] = useState<ChallengeView>();
  const [coordinator] = useState(() => new TurnstileCoordinator(setView));
  useEffect(() => {
    const unregister = setTurnstileHandler(coordinator.wait);
    return () => {
      unregister();
      coordinator.dispose();
    };
  }, [coordinator]);
  return { view, retry: coordinator.retry, abandon: coordinator.abandon };
}

type InlineTarget = (element: HTMLDivElement | null) => void;
const InlineTargetContext = createContext<InlineTarget | null>(null);

export function InlineTurnstileSlot() {
  const attach = useContext(InlineTargetContext);
  if (!attach) throw new Error("Turnstile provider is required");
  return <div ref={attach} />;
}

export default function TurnstileChallenge({ children }: { children?: ReactNode }) {
  const { view, retry, abandon } = useTurnstileChallenge();
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const presentation = view && (
    <ChallengePresentation view={view} target={target} retry={retry} abandon={abandon} />
  );
  return (
    <InlineTargetContext.Provider value={setTarget}>
      {children}
      {presentation}
    </InlineTargetContext.Provider>
  );
}

function ChallengePresentation({
  view,
  target,
  retry,
  abandon,
}: {
  view: ChallengeView;
  target: HTMLDivElement | null;
  retry: () => void;
  abandon: () => void;
}) {
  const close = view.kind === "retry" ? abandon : view.challenge.cancel;
  const content =
    view.kind === "retry" ? (
      <>
        <output>{view.message}</output>
        <Button label="安全確認を再試行" onClick={retry} />
        <Button label="登録を中止" onClick={abandon} />
      </>
    ) : (
      <>
        {view.kind === "verifying" ? (
          <output>安全確認を検証しています…</output>
        ) : (
          <TurnstileWidget challenge={view.challenge} compact={Boolean(target)} />
        )}
        <Button label="安全確認を中止" onClick={close} />
      </>
    );
  if (target) return createPortal(content, target);
  return (
    <Modal title="安全確認" close={close}>
      {view.kind !== "retry" && <p>クラウドへの接続を続けるため、安全確認を完了してください。</p>}
      {content}
    </Modal>
  );
}

function useTurnstileWidgetModel(challenge: Challenge, compact: boolean) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (container.current && !challenge.signal.aborted) {
      return mountChallenge(container.current, challenge, compact);
    }
  }, [challenge, compact]);
  return { container };
}

function TurnstileWidget({ challenge, compact }: { challenge: Challenge; compact: boolean }) {
  const { container } = useTurnstileWidgetModel(challenge, compact);
  return <div ref={container} aria-label="安全確認（Cloudflare Turnstile）" />;
}
