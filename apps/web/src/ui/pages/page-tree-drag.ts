import { type ComponentProps, useEffect, useState } from "react";
import { movePage } from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { type Item } from "@veylo/core";

type Drop = { id: string; placement: "before" | "after" };
type ButtonEvents = ComponentProps<"button">;
const dragType = "application/x-veylo-page";

export function usePageDrag(pageById: Map<string, Item>) {
  const [dragged, setDragged] = useState<string | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const clear = () => {
    setDragged(null);
    setDrop(null);
  };
  useEffect(() => {
    if (!dragged) return;
    const onEnd = () => {
      setDragged(null);
      setDrop(null);
    };
    window.addEventListener("dragend", onEnd);
    return () => window.removeEventListener("dragend", onEnd);
  }, [dragged]);
  const start: ButtonEvents["onDragStart"] = (event) => {
    const id = event.currentTarget.value;
    window.dispatchEvent(new Event("veylo:flush"));
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(dragType, id);
    setDragged(id);
  };
  const over: ButtonEvents["onDragOver"] = (event) => {
    const id = event.currentTarget.value;
    const source = dragged ? pageById.get(dragged) : undefined;
    const target = pageById.get(id);
    if (!source || !target || source.id === id || source.parentId !== target.parentId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const rect = event.currentTarget.getBoundingClientRect();
    const placement = event.clientY < rect.y + rect.height / 2 ? "before" : "after";
    setDrop((current) =>
      current?.id === id && current.placement === placement ? current : { id, placement },
    );
  };
  const leave: ButtonEvents["onDragLeave"] = (event) => {
    const target = event.relatedTarget;
    if (target instanceof Node && event.currentTarget.contains(target)) return;
    const id = event.currentTarget.value;
    setDrop((current) => (current?.id === id ? null : current));
  };
  const finish: ButtonEvents["onDrop"] = (event) => {
    event.preventDefault();
    const id = event.dataTransfer.getData(dragType);
    if (id === dragged && drop?.id === event.currentTarget.value) {
      run(() => movePage(id, drop.id, drop.placement));
    }
    clear();
  };
  return { dragged, drop, start, over, leave, finish, clear };
}
