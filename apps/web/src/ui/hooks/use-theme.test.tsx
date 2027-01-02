import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vite-plus/test";
import { requireValue } from "@veylo/shared";
import { syncThemeMeta, useTheme } from "./use-theme";

function ThemeHarness() {
  const { dark, toggleDark } = useTheme();
  return (
    <button type="button" onClick={toggleDark}>
      {dark ? "dark" : "light"}
    </button>
  );
}

afterEach(() => {
  localStorage.removeItem("veylo-theme");
  document.querySelector('meta[name="theme-color"]')?.remove();
  document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')?.remove();
});

it("toggles theme state and reacts to storage events", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<ThemeHarness />));
    const button = requireValue(host.querySelector("button"));
    expect(button.textContent).toBe("light");

    flushSync(() => button.click());
    expect(button.textContent).toBe("dark");
    expect(localStorage.getItem("veylo-theme")).toBe("dark");

    flushSync(() => button.click());
    expect(button.textContent).toBe("light");
    expect(localStorage.getItem("veylo-theme")).toBe("light");

    localStorage.setItem("veylo-theme", "dark");
    flushSync(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "veylo-theme", newValue: "dark" }));
    });
    expect(button.textContent).toBe("dark");
  } finally {
    root.unmount();
    host.remove();
  }
});

it("creates and updates theme-color and status-bar meta tags for light and dark modes", () => {
  syncThemeMeta(false);
  expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe(
    "#f8faff",
  );
  expect(
    document
      .querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
      ?.getAttribute("content"),
  ).toBe("default");

  syncThemeMeta(true);
  expect(document.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe(
    "#0d0d0d",
  );
  expect(
    document
      .querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
      ?.getAttribute("content"),
  ).toBe("black");
});
