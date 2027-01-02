import type * as RouterMod from "@tanstack/react-router";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type * as ThemeMod from "@/ui/hooks/use-theme";

type CapturedHead = {
  meta?: Array<Record<string, unknown>>;
  links?: Array<Record<string, unknown>>;
  scripts?: Array<Record<string, unknown>>;
};

type CapturedRootOptions = {
  head?: () => CapturedHead;
  shellComponent?: (props: { children: React.ReactNode }) => React.ReactElement;
};

const { themeState, syncThemeMetaMock, appMock, captured } = vi.hoisted(() => ({
  themeState: { dark: false },
  syncThemeMetaMock: vi.fn(),
  appMock: vi.fn(() => <div data-testid="mock-workspace-app">Workspace App</div>),
  captured: {
    rootOptions: undefined as CapturedRootOptions | undefined,
    workspaceComponent: undefined as (() => React.ReactElement) | undefined,
  },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof RouterMod>();
  return {
    ...actual,
    createRootRoute: (options: CapturedRootOptions) => {
      captured.rootOptions = options;
      return { options };
    },
    createFileRoute: () => (options: { ssr?: boolean; component?: () => React.ReactElement }) => {
      captured.workspaceComponent = options.component;
      return { options };
    },
    HeadContent: () => <meta name="mock-head" />,
    Scripts: () => <script data-testid="mock-scripts" />,
    ClientOnly: ({
      children,
      fallback,
    }: {
      children: React.ReactNode;
      fallback?: React.ReactNode;
    }) => (
      <div>
        <div data-testid="client-only-fallback">{fallback}</div>
        <div data-testid="client-only-children">{children}</div>
      </div>
    ),
  };
});

vi.mock("@/ui/browser-runtime-owner", () => ({
  BrowserRuntimeOwner: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="runtime-owner">{children}</div>
  ),
}));

vi.mock("@/ui/hooks/use-theme", async (importOriginal) => {
  const actual = await importOriginal<typeof ThemeMod>();
  return {
    ...actual,
    useTheme: () => ({ dark: themeState.dark, toggle: vi.fn() }),
    syncThemeMeta: syncThemeMetaMock,
  };
});

vi.mock("@/ui/app.client", () => ({
  default: appMock,
}));

import { Route as RootRoute } from "@/routes/__root";
import { Route as WorkspaceRoute } from "@/routes/_workspace";

let container: HTMLDivElement;
let root: Root | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  themeState.dark = false;
  syncThemeMetaMock.mockReset();
  appMock.mockClear();
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = undefined;
  container.remove();
});

function requireRootOptions() {
  if (!captured.rootOptions?.head || !captured.rootOptions.shellComponent) {
    throw new Error("Root route options were not captured");
  }
  return {
    head: captured.rootOptions.head,
    Shell: captured.rootOptions.shellComponent,
  };
}

function summarizeHead(metadata: CapturedHead) {
  return {
    hasTitle: (metadata.meta ?? []).some(
      (entry) => typeof entry.title === "string" && entry.title.includes("Veylo"),
    ),
    hasManifest: (metadata.links ?? []).some((entry) => entry.rel === "manifest"),
    scriptCount: metadata.scripts?.length ?? 0,
  };
}

function requireWorkspaceComponent() {
  if (!captured.workspaceComponent) {
    throw new Error("Workspace component was not captured");
  }
  return captured.workspaceComponent;
}

it("defines root route head metadata and renders RootDocument shell for light and dark modes", () => {
  expect(RootRoute).toBeDefined();
  const { head, Shell } = requireRootOptions();
  const summary = summarizeHead(head());
  expect(summary).toStrictEqual({ hasTitle: true, hasManifest: true, scriptCount: 1 });

  root = createRoot(container);
  flushSync(() => {
    root?.render(
      <Shell>
        <span>hello-root</span>
      </Shell>,
    );
  });

  expect(syncThemeMetaMock).toHaveBeenCalledWith(false);
  expect(container.textContent).toContain("hello-root");
  expect(container.querySelector('[data-testid="runtime-owner"]')).not.toBeNull();

  themeState.dark = true;
  flushSync(() => {
    root?.render(
      <Shell>
        <span>hello-dark</span>
      </Shell>,
    );
  });
  expect(syncThemeMetaMock).toHaveBeenCalledWith(true);
});

it("renders WorkspaceRoute with ClientOnly fallback and lazily loads App", async () => {
  expect(WorkspaceRoute).toBeDefined();
  const Comp = requireWorkspaceComponent();

  root = createRoot(container);
  flushSync(() => {
    root?.render(<Comp />);
  });

  expect(container.querySelector('[data-testid="client-only-fallback"]')?.textContent).toContain(
    "Veylo を準備しています",
  );
  await vi.waitFor(() => {
    expect(container.querySelector('[data-testid="mock-workspace-app"]')?.textContent).toBe(
      "Workspace App",
    );
  });
  expect(appMock).toHaveBeenCalled();
});
