import type { Preview } from "@storybook/react-vite";
import "@/styles.css";
import "./preview.css";

const preview: Preview = {
  globalTypes: {
    theme: {
      description: "アプリのテーマ",
      toolbar: { icon: "paintbrush", items: ["light", "dark"], dynamicTitle: true },
    },
  },
  initialGlobals: { theme: "light" },
  parameters: {
    layout: "fullscreen",
    backgrounds: { disable: true },
    viewport: {
      options: {
        mobile: { name: "Mobile", styles: { width: "390px", height: "844px" } },
        desktop: { name: "Desktop", styles: { width: "1280px", height: "900px" } },
      },
    },
    a11y: { test: "error" },
  },
  decorators: [
    (Story, context) => (
      <div
        className={context.globals.theme === "dark" ? "app dark story-canvas" : "app story-canvas"}
      >
        <Story />
      </div>
    ),
  ],
};

export default preview;
