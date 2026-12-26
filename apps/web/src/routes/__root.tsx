import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import { type ReactNode, useEffect } from "react";
import { BrowserRuntimeOwner } from "@/ui/browser-runtime-owner";
import {
  LIGHT_THEME_COLOR,
  statusBarStyleForMode,
  THEME_INIT_SCRIPT,
  themeColorForMode,
  useTheme,
} from "@/ui/hooks/use-theme";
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
      { name: "description", content: "プライベートなメモのための暗号化ワークスペース。" },
      { name: "theme-color", content: LIGHT_THEME_COLOR },
      { name: "mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-status-bar-style", content: "default" },
      { name: "apple-mobile-web-app-title", content: "Veylo" },
    ],
    links: [
      { rel: "stylesheet", href: css },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "icon", type: "image/svg+xml", href: "/icon.svg" },
      { rel: "icon", type: "image/png", sizes: "192x192", href: "/icon-192.png" },
      { rel: "apple-touch-icon", sizes: "180x180", href: "/apple-touch-icon.png" },
    ],
    scripts: [{ children: THEME_INIT_SCRIPT }],
  }),
  component: Outlet,
  notFoundComponent: NotFoundPage,
  shellComponent: RootDocument,
});

function RootDocument({ children }: { children: ReactNode }) {
  const { dark } = useTheme();
  useEffect(() => {
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", themeColorForMode(dark));
    document
      .querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
      ?.setAttribute("content", statusBarStyleForMode(dark));
  }, [dark]);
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
