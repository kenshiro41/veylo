import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { type Item } from "@veylo/core";
import { requireValue } from "@veylo/shared";
import { usePageDrag } from "./page-tree-drag";

const fixture = vi.hoisted(() => ({
  movePage: vi.fn<(id: string, targetId: string, placement: "before" | "after") => Promise<void>>(),
}));

vi.mock("@/application/vault.client", () => ({
  movePage: fixture.movePage,
}));

function makeItem(id: string, parentId: string | null = null): Item {
  return {
    id,
    kind: "notes",
    title: id,
    icon: "",
    tags: [],
    parentId,
    favorite: false,
    locked: false,
    order: 0,
    blocks: [],
  };
}

function DragHarness({ items }: { items: Map<string, Item> }) {
  const drag = usePageDrag(items);
  return (
    <div
      data-dragged={drag.dragged ?? ""}
      data-drop={drag.drop ? `${drag.drop.id}:${drag.drop.placement}` : ""}
    >
      {[...items.values()].map((item) => (
        <button
          key={item.id}
          type="button"
          value={item.id}
          draggable
          onDragStart={drag.start}
          onDragOver={drag.over}
          onDragLeave={drag.leave}
          onDrop={drag.finish}
        >
          <span>{item.id}</span>
        </button>
      ))}
    </div>
  );
}

afterEach(() => {
  fixture.movePage.mockReset();
});

it("tracks sibling drag placement, drops to movePage, ignores cross-parent drags, and clears on dragleave/dragend", async () => {
  fixture.movePage.mockResolvedValue();
  const items = new Map<string, Item>([
    ["a", makeItem("a", null)],
    ["b", makeItem("b", null)],
    ["c", makeItem("c", "a")],
  ]);
  const flushSpy = vi.fn();
  window.addEventListener("veylo:flush", flushSpy);

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    flushSync(() => root.render(<DragHarness items={items} />));
    const [btnA, btnB, btnC] = host.querySelectorAll<HTMLButtonElement>("button");
    const wrapper = requireValue(host.firstElementChild);

    const dt = new DataTransfer();
    const startEvt = new DragEvent("dragstart", { bubbles: true, dataTransfer: dt });
    flushSync(() => btnA.dispatchEvent(startEvt));
    expect(flushSpy).toHaveBeenCalledTimes(1);
    expect(wrapper.getAttribute("data-dragged")).toBe("a");

    // Cross-parent dragover is ignored
    const overC = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt });
    btnC.dispatchEvent(overC);
    expect(overC.defaultPrevented).toBe(false);
    expect(wrapper.getAttribute("data-drop")).toBe("");

    // Sibling dragover sets before/after based on vertical midpoint
    vi.spyOn(btnB, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 100, 40));
    const overTop = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      clientY: 110,
      dataTransfer: dt,
    });
    btnB.dispatchEvent(overTop);
    expect(overTop.defaultPrevented).toBe(true);
    await vi.waitFor(() => {
      expect(wrapper.getAttribute("data-drop")).toBe("b:before");
    });

    // Drag leave to child node is ignored; drag leave outside clears drop
    const childSpan = requireValue(btnB.querySelector("span"));
    btnB.dispatchEvent(new DragEvent("dragleave", { bubbles: true, relatedTarget: childSpan }));
    expect(wrapper.getAttribute("data-drop")).toBe("b:before");

    btnB.dispatchEvent(new DragEvent("dragleave", { bubbles: true, relatedTarget: host }));
    await vi.waitFor(() => {
      expect(wrapper.getAttribute("data-drop")).toBe("");
    });

    // Drag over bottom half and drop
    const overBottom = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      clientY: 135,
      dataTransfer: dt,
    });
    btnB.dispatchEvent(overBottom);
    await vi.waitFor(() => {
      expect(wrapper.getAttribute("data-drop")).toBe("b:after");
    });

    const dropEvt = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt });
    flushSync(() => btnB.dispatchEvent(dropEvt));
    await vi.waitFor(() => {
      expect(fixture.movePage).toHaveBeenCalledExactlyOnceWith("a", "b", "after");
    });
    expect(wrapper.getAttribute("data-dragged")).toBe("");

    // Window dragend clears active drag
    flushSync(() =>
      btnA.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: dt })),
    );
    expect(wrapper.getAttribute("data-dragged")).toBe("a");
    flushSync(() => window.dispatchEvent(new Event("dragend")));
    expect(wrapper.getAttribute("data-dragged")).toBe("");
  } finally {
    window.removeEventListener("veylo:flush", flushSpy);
    root.unmount();
    host.remove();
  }
});
