import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/ui/primitives/button.client";
import { Modal } from "@/ui/vault-dialog.client";
import { ApiError, api, setTurnstileHandler } from "@veylo/api-client";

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

class TurnstileError extends Error {}

export function isTurnstileFailure(error: unknown) {
  return (
    error instanceof TurnstileError ||
    (error instanceof ApiError &&
      error.status === 403 &&
      typeof error.data === "object" &&
      error.data !== null &&
      "error" in error.data &&
      error.data.error === "TURNSTILE_REQUIRED")
  );
}

type Challenge = {
  sitekey: string;
  signal: AbortSignal;
  resolve: () => void;
  reject: (error: Error) => void;
};
const cancelled = () => new TurnstileError("安全確認を中止しました");
const failed = () => new TurnstileError("安全確認に失敗しました。もう一度お試しください");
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
  const [challenge, setChallenge] = useState<Challenge>();
  const pending = useRef<Promise<void> | undefined>(undefined);
  const active = useRef<Challenge | undefined>(undefined);
  useEffect(() => {
    const unregister = setTurnstileHandler((sitekey) => {
      if (pending.current) return pending.current;
      const controller = new AbortController();
      pending.current = new Promise<void>((resolve, reject) => {
        const settle = (error?: Error) => {
          if (controller.signal.aborted) return;
          active.current = undefined;
          pending.current = undefined;
          controller.abort();
          setChallenge(undefined);
          if (error) reject(error);
          else resolve();
        };
        active.current = {
          sitekey,
          signal: controller.signal,
          resolve: () => settle(),
          reject: settle,
        };
        setChallenge(active.current);
      });
      return pending.current;
    });
    return () => {
      unregister();
      active.current?.reject(cancelled());
    };
  }, []);
  return { challenge, active };
}

const InlineTargetContext = createContext<((element: HTMLDivElement | null) => void) | null>(null);

export function InlineTurnstileSlot() {
  const attach = useContext(InlineTargetContext);
  if (!attach) throw new Error("Turnstile provider is required");
  return <div ref={attach} />;
}

function useInlineTarget(active: ReturnType<typeof useTurnstileChallenge>["active"]) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const current = useRef<HTMLDivElement | null>(null);
  const [attach] = useState(() => (element: HTMLDivElement | null) => {
    if (!element && current.current) active.current?.reject(cancelled());
    current.current = element;
    setTarget(element);
  });
  return { target, attach };
}

export default function TurnstileChallenge({ children }: { children?: ReactNode }) {
  const { challenge, active } = useTurnstileChallenge();
  const { target, attach } = useInlineTarget(active);
  return (
    <InlineTargetContext.Provider value={attach}>
      {challenge && <ChallengePresentation challenge={challenge} target={target} />}
      {children}
    </InlineTargetContext.Provider>
  );
}

function ChallengePresentation({
  challenge,
  target,
}: {
  challenge: Challenge;
  target: HTMLDivElement | null;
}) {
  const close = () => challenge.reject(cancelled());
  if (target)
    return createPortal(
      <>
        <TurnstileWidget challenge={challenge} compact />
        <Button label="安全確認を中止" onClick={close} />
      </>,
      target,
    );
  return (
    <Modal title="安全確認" close={close}>
      <p>クラウドへの接続を続けるため、安全確認を完了してください。</p>
      <TurnstileWidget challenge={challenge} />
    </Modal>
  );
}

function useTurnstileWidgetModel(challenge: Challenge, compact: boolean) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let widget: string | undefined;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, challenge.signal]);
    const fail = () => {
      if (!signal.aborted) challenge.reject(failed());
    };
    let verifying = false;
    const verify = (token: string) => {
      if (signal.aborted || verifying) return;
      verifying = true;
      api.v1.turnstile.verify({ token }, signal).then(
        () => {
          if (!signal.aborted) challenge.resolve();
        },
        fail,
      );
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

function TurnstileWidget({ challenge, compact = false }: { challenge: Challenge; compact?: boolean }) {
  const { container } = useTurnstileWidgetModel(challenge, compact);
  return <div ref={container} aria-label="Cloudflare Turnstile" />;
}
