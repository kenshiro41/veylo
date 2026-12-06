import { useRouter } from "@tanstack/react-router";
import { type MouseEvent, type MouseEventHandler, useEffect, useState } from "react";
import * as v from "valibot";
import { attachmentUrl, releaseAttachmentUrl, report, useVault } from "@/application/vault.client";
import { type getRouter } from "@/router";
import { run } from "@/ui/hooks/use-async-action";
import { type Item } from "@veylo/core";
import { idSchema } from "@veylo/shared";
function isPlainClick(event: MouseEvent<HTMLElement>, anchor: HTMLAnchorElement | null) {
  return (
    event.button === 0 &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    !event.altKey &&
    anchor?.target !== "_blank" &&
    !anchor?.hasAttribute("download")
  );
}
export function usePageLinks(choose: (item: Item) => void): MouseEventHandler<HTMLElement> {
  const navigation: { router?: ReturnType<typeof getRouter> } = {
    router: useRouter({ warn: false }),
  };
  const router = navigation.router;
  const [resources] = useState(() => ({
    generation: 0,
    downloads: new Map<string, ReturnType<typeof setTimeout>>(),
  }));
  useEffect(
    () => () => {
      resources.generation++;
      for (const [url, timer] of resources.downloads) {
        clearTimeout(timer);
        releaseAttachmentUrl(url);
      }
      resources.downloads.clear();
    },
    [resources],
  );
  const followHashLink = (match: RegExpExecArray, anchor: HTMLAnchorElement | null) => {
    if (match[1] === "page") {
      const candidateItem = useVault
        .getState()
        .items.find((candidateItem2) => candidateItem2.id === match[2]);
      if (candidateItem) {
        choose(candidateItem);
      } else {
        report(new Error("ページが見つからないか、アクセス権限がありません"));
      }
      return;
    }
    downloadAttachment(match[2], anchor?.textContent || "添付ファイル", resources);
  };
  const followRouteLink = (
    event: MouseEvent<HTMLElement>,
    anchor: HTMLAnchorElement | null,
    target: URL,
    path: RegExpExecArray,
  ) => {
    if (!isPlainClick(event, anchor)) return;
    if (!v.safeParse(idSchema, path[1]).success || !v.safeParse(idSchema, path[2]).success) return;
    event.preventDefault();
    event.stopPropagation();
    window.dispatchEvent(new Event("veylo:flush"));
    router?.history.push(target.pathname);
  };
  return (event) => {
    if (!(event.target instanceof Element)) return;
    const anchor = event.target.closest<HTMLAnchorElement>("a[href]");
    if (!anchor) return;
    const target = new URL(anchor.href, location.href);
    if (target.origin !== location.origin) return;
    const path = /^\/([^/]+)\/pages\/([^/]+)\/?$/.exec(target.pathname);
    if (path && router && !target.hash) {
      followRouteLink(event, anchor, target, path);
      return;
    }
    if (target.pathname !== location.pathname && target.pathname !== "/") return;
    const match = /^#(page|file)=([0-9a-f-]{36})$/.exec(target.hash);
    if (!match) return;
    event.preventDefault();
    event.stopPropagation();
    followHashLink(match, anchor);
  };
}
type DownloadResources = {
  generation: number;
  downloads: Map<string, ReturnType<typeof setTimeout>>;
};
function downloadAttachment(id: string, name: string, resources: DownloadResources) {
  const epoch = resources.generation;
  run(async () => {
    const url = await attachmentUrl(`veylo-file:${id}`);
    if (epoch !== resources.generation) {
      releaseAttachmentUrl(url);
      return;
    }
    const download = document.createElement("a");
    download.href = url;
    download.download = name;
    download.click();
    resources.downloads.set(
      url,
      setTimeout(() => {
        releaseAttachmentUrl(url);
        resources.downloads.delete(url);
      }, 1000),
    );
  });
}
