import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { requireValue } from "@veylo/shared";
import { SidebarResize, SidebarWidthSetting, useSidebarWidth } from "./sidebar-resize.client";

function ResizeHarness() {
  const { width, setWidth, setPreviewWidth } = useSidebarWidth();
  return (
    <div>
      <output>{width}</output>
      <SidebarResize width={width} setWidth={setWidth} setPreviewWidth={setPreviewWidth} />
      <SidebarWidthSetting />
    </div>
  );
}

afterEach(() => {
  localStorage.removeItem("veylo-sidebar-width");
  vi.restoreAllMocks();
});

it("updates sidebar width via keyboard, pointer drag, cancel, and range input", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<ResizeHarness />));
    const output = requireValue(host.querySelector("output"));
    const separator = requireValue(host.querySelector<HTMLElement>('[role="separator"]'));
    expect(output.textContent).toBe("272");

    // Keyboard controls: ArrowRight, Home, End
    flushSync(() =>
      separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
    );
    expect(output.textContent).toBe("288");

    flushSync(() =>
      separator.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })),
    );
    expect(output.textContent).toBe("200");

    flushSync(() =>
      separator.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
    );
    const maxWidth = Number(output.textContent);
    expect(maxWidth).toBeGreaterThanOrEqual(200);

    // Pointer drag preview and commit on lostpointercapture
    let captured = false;
    vi.spyOn(separator, "setPointerCapture").mockImplementation(() => {
      captured = true;
    });
    vi.spyOn(separator, "hasPointerCapture").mockImplementation(() => captured);

    flushSync(() =>
      separator.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          isPrimary: true,
          pointerId: 1,
          clientX: 300,
        }),
      ),
    );
    separator.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: 250 }),
    );
    const expectedDragged = Math.max(200, maxWidth - 50);
    await vi.waitFor(() => {
      expect(Number(output.textContent)).toBe(expectedDragged);
    });
    flushSync(() => {
      captured = false;
      separator.dispatchEvent(
        new PointerEvent("lostpointercapture", { bubbles: true, pointerId: 1 }),
      );
    });
    expect(Number(output.textContent)).toBe(expectedDragged);
    expect(localStorage.getItem("veylo-sidebar-width")).toBe(String(expectedDragged));

    // Pointer cancel clears preview without committing
    flushSync(() =>
      separator.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          button: 0,
          isPrimary: true,
          pointerId: 2,
          clientX: 250,
        }),
      ),
    );
    separator.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, pointerId: 2, clientX: 210 }),
    );
    await vi.waitFor(() => {
      expect(Number(output.textContent)).toBe(Math.max(200, expectedDragged - 40));
    });
    flushSync(() => {
      captured = false;
      separator.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 2 }));
    });
    expect(Number(output.textContent)).toBe(expectedDragged);

    // Range input updates width
    const range = requireValue(host.querySelector<HTMLInputElement>('input[type="range"]'));
    Reflect.set(HTMLInputElement.prototype, "value", "240", range);
    flushSync(() => {
      range.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(output.textContent).toBe("240");
  } finally {
    root.unmount();
    host.remove();
  }
});
