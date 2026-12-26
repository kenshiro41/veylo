import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { Button } from "@/ui/primitives/button.client";
import css from "@/styles.css?inline";

const themes = [
  {
    dark: false,
    primary: "rgb(37, 99, 235)",
    primaryHover: "rgb(29, 78, 216)",
    destructive: "rgb(185, 28, 28)",
    text: "rgb(255, 255, 255)",
  },
  {
    dark: true,
    primary: "rgb(37, 99, 235)",
    primaryHover: "rgb(45, 104, 235)",
    destructive: "rgb(248, 113, 113)",
    text: "rgb(9, 9, 9)",
  },
];

for (const theme of themes) {
  for (const variant of ["primary", "destructive"] as const) {
    it(`preserves ${variant} colors in ${theme.dark ? "dark" : "light"} mode`, async () => {
      const sheet = document.createElement("style");
      sheet.textContent = css;
      document.head.append(sheet);
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      const render = (disabled: boolean) =>
        flushSync(() =>
          root.render(
            createElement(
              "div",
              { className: theme.dark ? "app dark" : "app" },
              createElement(Button, { label: "検証用ボタン", variant, disabled }),
              createElement("p", null, "ポインター退避領域"),
            ),
          ),
        );
      const button = page.getByRole("button", { name: "検証用ボタン", exact: true });
      const pointerTarget = page.getByText("ポインター退避領域", { exact: true });
      const colors = {
        backgroundColor: theme[variant],
        color: variant === "primary" ? "rgb(255, 255, 255)" : theme.text,
      };
      const hoverColors = {
        ...colors,
        backgroundColor: variant === "primary" ? theme.primaryHover : colors.backgroundColor,
      };
      try {
        render(false);
        await pointerTarget.hover();
        await expect.element(button).toHaveStyle(colors);
        await userEvent.keyboard("{Tab}");
        await expect.element(button).toHaveFocus();
        await expect.element(button).toHaveStyle({
          ...colors,
          outlineStyle: "solid",
          outlineColor: theme.dark ? "rgb(147, 197, 253)" : "rgb(37, 99, 235)",
        });
        await button.hover();
        await expect.element(button).toHaveStyle(hoverColors);
        await pointerTarget.hover();
        await expect.element(button).toHaveStyle(colors);
        render(true);
        await expect.element(button).toBeDisabled();
        await expect.element(button).toHaveStyle({ ...colors, opacity: "0.55" });
      } finally {
        flushSync(() => root.unmount());
        container.remove();
        sheet.remove();
      }
    });
  }
}
