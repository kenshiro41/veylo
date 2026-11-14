import { useEffect, useRef, type MouseEventHandler } from "react";
import { useRouter } from "@tanstack/react-router";
import { idSchema } from "@veylo/shared";
import type { Item } from "@veylo/core";
import { attachmentUrl, report, useVault } from "../application/vault.client";
import { run } from "./use-async-action";

export function usePageLinks(choose: (item: Item) => void): MouseEventHandler<HTMLElement> {
  const router = useRouter({ warn: false });
  const lifecycle = useRef(0);
  const downloads = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    return () => {
      lifecycle.current++;
      for (const [url, timer] of downloads.current) {
        clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
      downloads.current.clear();
    };
  }, []);

  return (event) => {
    if (!(event.target instanceof Element)) return;
    const anchor = event.target.closest<HTMLAnchorElement>("a[href]");
    const target = anchor && new URL(anchor.href, location.href);
    if (!target || target.origin !== location.origin) return;
    const path = /^\/([^/]+)\/pages\/([^/]+)\/?$/.exec(target.pathname);
    if (path && router && !target.hash) {
      if (
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey ||
        anchor?.target === "_blank" ||
        anchor?.hasAttribute("download")
      )
        return;
      if (!idSchema.safeParse(path[1]).success || !idSchema.safeParse(path[2]).success) return;
      event.preventDefault();
      event.stopPropagation();
      window.dispatchEvent(new Event("veylo:flush"));
      router.history.push(target.pathname);
      return;
    }
    if (target.pathname !== location.pathname && target.pathname !== "/") return;
    const match = /^#(page|file)=([0-9a-f-]{36})$/.exec(target.hash);
    if (!match) return;
    event.preventDefault();
    event.stopPropagation();
    if (match[1] === "page") {
      const item = useVault.getState().items.find((item) => item.id === match[2]);
      if (item) {
        choose(item);
      } else report(new Error("ページが見つからないか、アクセス権限がありません"));
    } else {
      const epoch = lifecycle.current;
      const name = anchor?.textContent || "添付ファイル";
      run(async () => {
        const url = await attachmentUrl(`veylo-file:${match[2]}`);
        if (epoch !== lifecycle.current) {
          URL.revokeObjectURL(url);
          return;
        }
        const download = document.createElement("a");
        download.href = url;
        download.download = name;
        download.click();
        downloads.current.set(
          url,
          setTimeout(() => {
            URL.revokeObjectURL(url);
            downloads.current.delete(url);
          }, 1000),
        );
      });
    }
  };
}
