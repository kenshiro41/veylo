import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import { type ReactNode } from "react";
import { BrowserRuntimeOwner } from "@/ui/browser-runtime-owner";
import { useTheme } from "@/ui/hooks/use-theme";
import { NotFoundPage } from "@/ui/not-found";
import css from "@/styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1, interactive-widget=resizes-content",
      },
      { title: "Veylo — 暗号化メモ" },
      { name: "description", content: "プライベートなメモのための、暗号化ワークスペース。" },
      { name: "theme-color", content: "#2563eb" },
    ],
    links: [
      { rel: "stylesheet", href: css },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "icon", type: "image/svg+xml", href: "/icon.svg" },
    ],
  }),
  component: Outlet,
  notFoundComponent: NotFoundPage,
  shellComponent: RootDocument,
});

function RootDocument({ children }: { children: ReactNode }) {
  const { dark } = useTheme();
  return (
    <html lang="ja" data-mode={dark ? "dark" : "light"}>
      <head>
        <HeadContent />
      </head>
      <body>
        <BrowserRuntimeOwner>{children}</BrowserRuntimeOwner>
        <Scripts />
      </body>
    </html>
  );
}
