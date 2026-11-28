import { useEffect, useRef, useState } from "react";
import { Modal } from "@/ui/vault-dialog.client";
import { api, setTurnstileHandler } from "@veylo/api-client";
interface Turnstile {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      theme?: string;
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
type Challenge = { sitekey: string; resolve: () => void; reject: (error: Error) => void };
let loading: Promise<void> | undefined;
function loadTurnstile() {
  if (window.turnstile) return Promise.resolve();
  if (loading) return loading;
  loading = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    const rejectLoad = (message: string) => {
      loading = undefined;
      script.remove();
      reject(new Error(message));
    };
    script.addEventListener(
      "load",
      () => {
        loading = undefined;
        if (window.turnstile) resolve();
        else rejectLoad("Turnstile unavailable");
      },
      { once: true },
    );
    script.addEventListener("error", () => rejectLoad("Turnstile script failed"), { once: true });
    document.head.appendChild(script);
  });
  return loading;
}
function useTurnstileChallenge() {
  const [challenge, setChallenge] = useState<Challenge>();
  const pending = useRef<Promise<void> | undefined>(undefined);
  const active = useRef<Challenge | undefined>(undefined);
  useEffect(() => {
    const unregister = setTurnstileHandler((sitekey) => {
      // Bootstrap, attachment and sync requests can need the same verification at once.
      if (pending.current) return pending.current;
      pending.current = new Promise<void>((resolve, reject) => {
        active.current = { sitekey, resolve, reject };
        setChallenge(active.current);
      }).finally(() => {
        pending.current = undefined;
        active.current = undefined;
        setChallenge(undefined);
      });
      return pending.current;
    });
    return () => {
      unregister();
      active.current?.reject(new Error("安全確認を中止しました"));
    };
  }, []);
  const close = () => challenge?.reject(new Error("安全確認を中止しました"));
  return { challenge, close };
}
export default function TurnstileChallenge() {
  const { challenge, close } = useTurnstileChallenge();
  if (!challenge) return null;
  return (
    <Modal title="安全確認" close={close}>
      <p>クラウドへの接続を続けるため、安全確認を完了してください。</p>
      <TurnstileWidget challenge={challenge} />
    </Modal>
  );
}
function useTurnstileWidgetModel({ challenge }: { challenge: Challenge }) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let widget: string | undefined;
    let removed = false;
    const fail = () =>
      challenge.reject(new Error("安全確認に失敗しました。もう一度お試しください"));
    const render = () => {
      if (removed || !container.current) return;
      if (!window.turnstile) {
        fail();
        return;
      }
      try {
        widget = window.turnstile.render(container.current, {
          sitekey: challenge.sitekey,
          action: "api",
          language: "ja",
          callback: (token: string) => {
            api.v1.turnstile.verify({ token }).then(challenge.resolve, fail);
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
      loadTurnstile().then(render, fail);
    }
    const timeout = setTimeout(fail, 120000);
    return () => {
      removed = true;
      clearTimeout(timeout);
      if (widget !== undefined) window.turnstile?.remove(widget);
    };
  }, [challenge]);
  return { container };
}
function TurnstileWidget({ challenge }: { challenge: Challenge }) {
  const { container } = useTurnstileWidgetModel({ challenge });
  return <div ref={container} aria-label="Cloudflare Turnstile" />;
}
