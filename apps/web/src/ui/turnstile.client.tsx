import { useEffect, useRef, useState } from "react";
import { request, setTurnstileHandler } from "@veylo/api-client";
import { Modal } from "./components.client";

interface Turnstile {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
}
declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}
type Challenge = { sitekey: string; resolve: () => void; reject: (error: Error) => void };
let loading: Promise<void> | undefined;

export default function TurnstileChallenge() {
  const [challenge, setChallenge] = useState<Challenge>();
  const pending = useRef<Promise<void> | undefined>(undefined);
  const active = useRef<Challenge | undefined>(undefined);
  useEffect(() => {
    const unregister = setTurnstileHandler((sitekey) => {
      // Bootstrap, attachment and sync requests can need the same verification at once.
      return (pending.current ??= new Promise<void>((resolve, reject) => {
        active.current = { sitekey, resolve, reject };
        setChallenge(active.current);
      }).finally(() => {
        pending.current = undefined;
        active.current = undefined;
        setChallenge(undefined);
      }));
    });
    return () => {
      unregister();
      active.current?.reject(new Error("安全確認を中止しました"));
    };
  }, []);
  if (!challenge) return null;
  return (
    <Modal title="安全確認" close={() => challenge.reject(new Error("安全確認を中止しました"))}>
      <p>クラウドへの接続を続けるため、安全確認を完了してください。</p>
      <TurnstileWidget challenge={challenge} />
    </Modal>
  );
}

function TurnstileWidget({ challenge }: { challenge: Challenge }) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let widget: string | undefined;
    let removed = false;
    const fail = () =>
      challenge.reject(new Error("安全確認に失敗しました。もう一度お試しください"));
    const render = () => {
      if (removed || !window.turnstile || !container.current) return;
      try {
        widget = window.turnstile.render(container.current, {
          sitekey: challenge.sitekey,
          action: "api",
          language: "ja",
          callback: (token: string) => {
            void request("/turnstile/verify", { token }).then(challenge.resolve, fail);
          },
          "error-callback": fail,
          "expired-callback": fail,
          "timeout-callback": fail,
        });
      } catch {
        fail();
      }
    };
    if (window.turnstile) render();
    else {
      loading ??= new Promise<void>((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => {
          loading = undefined;
          script.remove();
          reject(new Error("Turnstile script failed"));
        };
        document.head.appendChild(script);
      });
      void loading.then(render, fail);
    }
    const timeout = setTimeout(fail, 120000);
    return () => {
      removed = true;
      clearTimeout(timeout);
      if (widget !== undefined) window.turnstile?.remove(widget);
    };
  }, [challenge]);
  return <div ref={container} aria-label="Cloudflare Turnstile" />;
}
