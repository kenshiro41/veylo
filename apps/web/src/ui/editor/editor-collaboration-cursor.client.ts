import { useEffect } from "react";
import { COLLABORATOR_COLORS } from "@/application/pages/page-collaboration.client";
import type { PageDocument } from "@/application/pages/page-crdt.client";
import {
  activatePageAwareness,
  pageAwareness,
  pickCollaboratorColor,
  useVault,
} from "@/application/vault.client";

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/u;
const CONTROL_CHAR_PATTERN = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;
const MAX_NAME_LENGTH = 64;

function sanitizeCursorName(raw: unknown): string {
  if (typeof raw !== "string") return "メンバー";
  const cleaned = raw.replace(CONTROL_CHAR_PATTERN, "").trim().slice(0, MAX_NAME_LENGTH);
  return cleaned.length > 0 ? cleaned : "メンバー";
}

function sanitizeCursorColor(raw: unknown): string {
  return typeof raw === "string" && HEX_COLOR_PATTERN.test(raw) ? raw : COLLABORATOR_COLORS[0];
}

function renderCollaborationCursor(user: { name?: unknown; color?: unknown }): HTMLElement {
  const safeName = sanitizeCursorName(user.name);
  const safeColor = sanitizeCursorColor(user.color);

  const base = document.createElement("span");
  base.className = "bn-collaboration-cursor__base";
  base.setAttribute("data-active", "");
  base.setAttribute("data-testid", "collaboration-cursor");
  base.setAttribute("data-collaboration-user", safeName);
  base.setAttribute("aria-hidden", "true");

  const caret = document.createElement("span");
  caret.className = "bn-collaboration-cursor__caret";
  caret.setAttribute("contenteditable", "false");
  caret.style.backgroundColor = safeColor;

  const label = document.createElement("span");
  label.className = "bn-collaboration-cursor__label";
  label.style.backgroundColor = safeColor;
  label.style.color = "#ffffff";
  label.textContent = safeName;

  caret.append(label);
  base.append("\u2060", caret, "\u2060");
  return base;
}

export function usePageCollaboration(page: PageDocument) {
  const displayName = useVault((state) => state.accountDisplayName);
  const userId = useVault((state) => state.session?.userId ?? state.accountId);
  useEffect(() => activatePageAwareness(page), [page]);
  return {
    userId,
    collaboration: {
      fragment: page.doc.getXmlFragment("body"),
      provider: { awareness: pageAwareness(page) },
      showCursorLabels: "always" as const,
      renderCursor: renderCollaborationCursor,
      user: {
        name: sanitizeCursorName(displayName ?? "メンバー"),
        color: pickCollaboratorColor(userId ?? "local"),
      },
    },
  };
}
