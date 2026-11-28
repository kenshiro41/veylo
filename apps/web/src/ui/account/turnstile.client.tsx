import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  type Challenge,
  type ChallengeView,
  TurnstileCoordinator,
  cancelled,
  failed,
} from "@/ui/account/turnstile-coordinator.client";
import { Button } from "@/ui/primitives/button.client";
import { Modal } from "@/ui/vault-dialog.client";
import { setTurnstileHandler } from "@veylo/api-client";

interface Turnstile {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      theme?: string;
      size?: "normal" | "compact";
      action: string;
      language: string;
      callback: (token: string) => void;
      "error-callback": () => void;
      "timeout-callback": () => void;
      "expired-callback": () => void;
    },
  ): string;
  remove(id: string): void;
}
declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

let loading: Promise<void> | undefined;

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve();
  if (loading) return loading;
  loading = loadScript().finally(() => {
    loading = undefined;
  });
  return loading;
}

function loadScript() {
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    let finished = false;
    const complete = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      if (error) {
        script.remove();
        reject(error);
      } else resolve();
    };
    const timeout = setTimeout(() => complete(new Error("Turnstile script timed out")), 120000);
    script.addEventListener(
      "load",
      () => complete(window.turnstile ? undefined : new Error("Turnstile unavailable")),
      { once: true },
    );
    script.addEventListener(
      "error",
      () => complete(new Error("Turnstile script failed")),
      { once: true },
    );
    try {
      document.head.appendChild(script);
    } catch {
      complete(new Error("Turnstile script failed"));
    }
  });
}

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
      {presentation}
      {children}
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
  if (view.kind === "retry") {
    const content = (
      <>
        <p role="status">{view.message}</p>
        <Button label="安全確認を再試行" onClick={retry} />
        <Button label="登録を中止" onClick={abandon} />
      </>
    );
    if (target) return createPortal(content, target);
    return (
      <Modal title="安全確認" close={abandon}>
        {content}
      </Modal>
    );
  }
  const { challenge } = view;
  const close = () => challenge.reject(cancelled());
  const content = (
    <>
      {view.kind === "verifying" ? (
        <p role="status">安全確認を検証中…</p>
      ) : (
        <TurnstileWidget challenge={challenge} compact={Boolean(target)} />
      )}
      <Button label="安全確認を中止" onClick={close} />
    </>
  );
  if (target) return createPortal(content, target);
  return (
    <Modal title="安全確認" close={close}>
      <p>クラウドへの接続を続けるため、安全確認を完了してください。</p>
      {content}
    </Modal>
  );
}

function useTurnstileWidgetModel(challenge: Challenge, compact: boolean) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let widget: string | undefined;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, challenge.signal]);
    let submitted = false;
    const fail = () => {
      if (!signal.aborted && !submitted) challenge.reject(failed());
    };
    const verify = (token: string) => {
      if (signal.aborted || submitted) return;
      submitted = true;
      challenge.submit(token);
    };
    const render = () => {
      if (signal.aborted || !container.current) return;
      if (!window.turnstile) {
        fail();
        return;
      }
      try {
        widget = window.turnstile.render(container.current, {
          sitekey: challenge.sitekey,
          size: compact ? "compact" : "normal",
          action: "api",
          language: "ja",
          callback: verify,
          "error-callback": fail,
          "expired-callback": fail,
          "timeout-callback": fail,
        });
      } catch {
        fail();
      }
    };
    if (window.turnstile) render();
    else loadTurnstile().then(render, fail);
    const timeout = setTimeout(fail, 120000);
    return () => {
      controller.abort();
      clearTimeout(timeout);
      if (widget !== undefined) window.turnstile?.remove(widget);
    };
  }, [challenge, compact]);
  return { container };
}

function TurnstileWidget({ challenge, compact }: { challenge: Challenge; compact: boolean }) {
  const { container } = useTurnstileWidgetModel(challenge, compact);
  return <div ref={container} aria-label="Cloudflare Turnstile" />;
}
