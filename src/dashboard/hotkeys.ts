import { useEffect, useRef } from "react";
import type { Page } from "./location";

/** True when the key press belongs to a text field, a select or an editable region. */
export function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

/** A row in the keyboard shortcuts list: single letters are written as typed, Shift as ⇧, Command as ⌘. */
export type ShortcutRow = { keys: string; label: string };

/** Where the keyboard is: which page is open, whether a review is open, and whether the chat question box has focus. */
export type ShortcutContext = {
  page: Page;
  reviewOpen: boolean;
  chatFocused: boolean;
};

const navigationRow: ShortcutRow = { keys: "J / K", label: "Next / previous pull request" };
const searchRow: ShortcutRow = { keys: "/", label: "Search pull requests" };
const sidebarRow: ShortcutRow = { keys: "⌘B", label: "Show or hide the sidebar" };
const helpRow: ShortcutRow = { keys: "?", label: "Show these shortcuts" };

/**
 * The rows the keyboard icon lists for the current view and focus. Review shortcuts only run in the review view,
 * and chat shortcuts never run while the question box has focus, so neither is offered there.
 */
export function shortcutsFor({ page, reviewOpen, chatFocused }: ShortcutContext): readonly ShortcutRow[] {
  if (page !== "reviews") return [sidebarRow, helpRow];
  if (!reviewOpen) return [navigationRow, searchRow, sidebarRow, helpRow];
  if (chatFocused) return [sidebarRow, helpRow];
  return [
    navigationRow,
    { keys: "H / L", label: "Previous / next tab" },
    searchRow,
    { keys: "⇧O", label: "Switch the pull request list between open and closed" },
    { keys: "⌘A", label: "Select or clear every pull request shown" },
    { keys: "⇧C", label: "Chat with this PR (or the focused finding)" },
    { keys: "⇧S", label: "Use the focused finding as chat context" },
    { keys: "F", label: "Copy the focused finding's fix prompt" },
    { keys: "R", label: "Toggle reviewed for the hovered file" },
    { keys: "← / →", label: "Previous / next Tour step (on the Tour tab)" },
    sidebarRow,
    helpRow,
  ];
}

/**
 * One keydown listener per component. The handler gets a normalised key ("j", "/", "shift+c", "mod+b") and returns
 * true when it used the key, which cancels the browser default. Keys typed into fields are left alone, except
 * Escape, Mod+B and Mod+A (outside fields, where Mod+A selects text natively). Other Mod combos are ignored.
 */
export function useHotkeys(handler: (key: string, event: KeyboardEvent) => boolean | void, enabled = true) {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.isComposing) return;
      const mod = event.metaKey || event.ctrlKey;
      const lower = event.key.toLowerCase();
      if (isTyping(event.target) && (!mod || lower === "a") && event.key !== "Escape") return;
      if (mod && lower !== "b" && lower !== "a") return;
      let key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (mod) key = `mod+${key}`;
      else if (event.shiftKey && event.key.length === 1 && /[a-z]/i.test(event.key)) key = `shift+${key}`;
      if (latest.current(key, event)) event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
