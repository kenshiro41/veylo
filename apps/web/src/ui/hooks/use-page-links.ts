import { useRouter } from "@tanstack/react-router";
import { type MouseEvent, type MouseEventHandler, useEffect, useState } from "react";
import { attachmentUrl, releaseAttachmentUrl, report, useVault } from "@/application/vault.client";
import { type getRouter } from "@/router";
import {
  classifyLinkUrl,
  isInternalHashLink,
  isWorkspacePagePath,
} from "@/ui/editor/external-link";
import { run } from "@/ui/hooks/use-async-action";
import { type Item } from "@veylo/core";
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
  ) => {
    if (!isPlainClick(event, anchor)) return;
    event.preventDefault();
    event.stopPropagation();
    window.dispatchEvent(new Event("veylo:flush"));
    router?.history.push(target.pathname);
  };
  const followInternalLink = (
    event: MouseEvent<HTMLElement>,
    anchor: HTMLAnchorElement,
    target: URL,
  ) => {
    if (router && !target.hash && isWorkspacePagePath(target.pathname)) {
      followRouteLink(event, anchor, target);
      return;
    }
    const match = isInternalHashLink(target, new URL(location.href));
    if (!match) return;
    event.preventDefault();
    event.stopPropagation();
    followHashLink(match, anchor);
  };
  return (event) => {
    if (!(event.target instanceof Element)) return;
    const anchor = event.target.closest<HTMLAnchorElement>("a[href]");
    const rawHref = anchor?.getAttribute("href");
    if (!anchor || !rawHref) return;
    const classified = classifyLinkUrl(rawHref, location.href);
    if (classified.kind === "unsafe") {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (classified.kind === "external") {
      window.dispatchEvent(new Event("veylo:flush"));
      return;
    }
    if (classified.kind === "internal") {
      followInternalLink(event, anchor, classified.target);
    }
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
