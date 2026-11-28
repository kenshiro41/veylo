const checklist = '[data-content-type="checkListItem"]';

function nameCheckbox(block: Element) {
  const checkbox = block.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!checkbox) return;
  const name = block.querySelector(".bn-inline-content")?.textContent?.trim();
  const label = name || "空のチェック項目";
  if (checkbox.getAttribute("aria-label") !== label) {
    checkbox.setAttribute("aria-label", label);
  }
}

function collectChecklists(node: Node, blocks: Set<Element>) {
  const element = node instanceof Element ? node : node.parentElement;
  const parent = element?.closest(checklist);
  if (parent) blocks.add(parent);
  if (node instanceof Element) {
    for (const block of node.querySelectorAll(checklist)) blocks.add(block);
  }
}

export function observeChecklistNames(root: HTMLElement) {
  for (const block of root.querySelectorAll(checklist)) nameCheckbox(block);
  // Keep presentation-only names in sync without modifying the BlockNote document.
  const observer = new MutationObserver((records) => {
    const blocks = new Set<Element>();
    for (const record of records) {
      const element = record.target instanceof Element ? record.target : record.target.parentElement;
      const block = element?.closest(checklist);
      if (block) blocks.add(block);
      for (const node of record.addedNodes) collectChecklists(node, blocks);
    }
    for (const block of blocks) {
      if (root.contains(block)) nameCheckbox(block);
    }
  });
  observer.observe(root, { subtree: true, childList: true, characterData: true });
  return () => observer.disconnect();
}
