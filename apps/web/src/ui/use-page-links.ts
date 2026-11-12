import { useEffect, useRef, type MouseEventHandler } from "react";
import type { Item } from "@veylo/core";
import { attachmentUrl, report, useVault } from "../application/vault.client";
import { run } from "./use-async-action";

export function usePageLinks(choose: (item: Item) => void): MouseEventHandler<HTMLElement> {
  const lifecycle = useRef(0);
  const downloads = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const followPageLink = () => {
      const id = new URLSearchParams(location.hash.slice(1)).get("page");
      if (id && useVault.getState().items.some((item) => item.id === id)) {
        window.dispatchEvent(new Event("veylo:flush"));
        useVault.setState({ selected: id });
      }
    };
    followPageLink();
    window.addEventListener("hashchange", followPageLink);
    return () => {
      lifecycle.current++;
      window.removeEventListener("hashchange", followPageLink);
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
    if (!target || target.origin !== location.origin || target.pathname !== location.pathname)
      return;
    const match = /^#(page|file)=([0-9a-f-]{36})$/.exec(target.hash);
    if (!match) return;
    event.preventDefault();
    event.stopPropagation();
    if (match[1] === "page") {
      const item = useVault.getState().items.find((item) => item.id === match[2]);
      if (item) {
        choose(item);
        window.history.replaceState(window.history.state, "", target.hash);
      } else report(new Error("リンク先のページが見つかりません"));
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
