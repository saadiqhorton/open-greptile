import { useEffect, useRef } from "react";

/** True when the key press belongs to a text field, a select or an editable region. */
export function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

/** What a shortcut is called in the list: single letters are written as typed, Shift as ⇧, Command as ⌘. */
export const shortcuts = [
  { keys: "J / K", label: "Next / previous pull request" },
  { keys: "H / L", label: "Previous / next tab" },
  { keys: "/", label: "Search pull requests" },
  { keys: "⇧C", label: "Chat with this PR (or the focused finding)" },
  { keys: "⇧S", label: "Use the focused finding as chat context" },
  { keys: "F", label: "Copy the focused finding's fix prompt" },
  { keys: "⌘B", label: "Show or hide the sidebar" },
  { keys: "?", label: "Show these shortcuts" },
] as const;

/**
 * One keydown listener per component. The handler gets a normalised key ("j", "/", "shift+c", "mod+b") and returns
 * true when it used the key, which cancels the browser default. Keys typed into fields are left alone, except
 * Escape and Mod combos.
 */
export function useHotkeys(handler: (key: string, event: KeyboardEvent) => boolean | void, enabled = true) {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.isComposing) return;
      const mod = event.metaKey || event.ctrlKey;
      if (isTyping(event.target) && !mod && event.key !== "Escape") return;
      if (mod && event.key.toLowerCase() !== "b") return;
      let key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (mod) key = `mod+${key}`;
      else if (event.shiftKey && event.key.length === 1 && /[a-z]/i.test(event.key)) key = `shift+${key}`;
      if (latest.current(key, event)) event.preventDefault();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
