import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished } from "vite-plus/test";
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

const buttonCases = themes.flatMap((theme) =>
  (["primary", "destructive"] as const).map((variant) => {
    const colors = {
      backgroundColor: theme[variant],
      color: variant === "primary" ? "rgb(255, 255, 255)" : theme.text,
    };
    return {
      mode: theme.dark ? "dark" : "light",
      className: theme.dark ? "app dark" : "app",
      variant,
      colors,
      hoverColors: {
        ...colors,
        backgroundColor: variant === "primary" ? theme.primaryHover : colors.backgroundColor,
      },
      outlineColor: theme.dark ? "rgb(147, 197, 253)" : "rgb(37, 99, 235)",
    };
  }),
);

it.for(buttonCases)("preserves $variant colors in $mode mode", async (testCase) => {
  const sheet = document.createElement("style");
  sheet.textContent = css;
  document.head.append(sheet);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  onTestFinished(() => {
    flushSync(() => root.unmount());
    container.remove();
    sheet.remove();
  });
  const render = (disabled: boolean) =>
    flushSync(() =>
      root.render(
        createElement(
          "div",
          { className: testCase.className },
          createElement(Button, { label: "検証用ボタン", variant: testCase.variant, disabled }),
          createElement("p", null, "ポインター退避領域"),
        ),
      ),
    );
  const button = page.getByRole("button", { name: "検証用ボタン", exact: true });
  const pointerTarget = page.getByText("ポインター退避領域", { exact: true });
  render(false);
  await pointerTarget.hover();
  await expect.element(button).toHaveStyle(testCase.colors);
  await userEvent.keyboard("{Tab}");
  await expect.element(button).toHaveFocus();
  await expect.element(button).toHaveStyle({
    ...testCase.colors,
    outlineStyle: "solid",
    outlineColor: testCase.outlineColor,
  });
  await button.hover();
  await expect.element(button).toHaveStyle(testCase.hoverColors);
  await pointerTarget.hover();
  await expect.element(button).toHaveStyle(testCase.colors);
  render(true);
  await expect.element(button).toBeDisabled();
  await expect.element(button).toHaveStyle({ ...testCase.colors, opacity: "0.55" });
});
