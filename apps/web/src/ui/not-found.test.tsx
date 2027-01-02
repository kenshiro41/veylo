import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { NotFoundPage } from "./not-found";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

it("renders the 404 heading and home link", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<NotFoundPage />));
    expect(host.querySelector("h1")?.textContent).toBe("ページが見つかりません");
    const link = host.querySelector("a");
    expect(link?.getAttribute("href")).toBe("/");
    expect(link?.textContent).toBe("ホームに戻る");
  } finally {
    root.unmount();
    host.remove();
  }
});
