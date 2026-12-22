import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { ModelOption } from "../api";

type Load = { state: "idle" | "loading" | "ready" | "error"; models: ModelOption[]; message?: string };

/**
 * A searchable, scrollable model list with a free-text fallback (ARIA combobox +
 * listbox). The list comes from the worker, which asks the provider; when that
 * fails the message says why and a typed name still works.
 */
export function ModelPicker({ label, value, onChange, load, disabled, locked, reloadKey }: {
  label: string;
  value: string;
  onChange: (model: string) => void;
  /** Fetches the provider's models through the worker. */
  load: () => Promise<ModelOption[]>;
  disabled?: boolean;
  /** Set in .env: shown, not editable. */
  locked?: boolean;
  /** Changes when the provider or address changes, so the next open fetches again. */
  reloadKey: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [list, setList] = useState<Load>({ state: "idle", models: [] });
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const loadedFor = useRef<string>("");

  const fetchList = useCallback(async () => {
    loadedFor.current = reloadKey;
    setList((current) => ({ state: "loading", models: current.models }));
    try {
      setList({ state: "ready", models: await load() });
    } catch (reason) {
      setList({ state: "error", models: [], message: reason instanceof Error ? reason.message : String(reason) });
    }
  }, [load, reloadKey]);

  useEffect(() => {
    if (open && loadedFor.current !== reloadKey) void fetchList();
  }, [open, reloadKey, fetchList]);

  const typed = query.trim();
  const filtered = useMemo(() => {
    const needle = typed.toLowerCase();
    return needle ? list.models.filter((model) => model.id.toLowerCase().includes(needle) || model.detail?.toLowerCase().includes(needle)) : list.models;
  }, [list.models, typed]);
  const offerTyped = Boolean(typed) && !list.models.some((model) => model.id === typed);
  const options = useMemo(() => [...filtered.map((model) => ({ ...model, typed: false })), ...(offerTyped ? [{ id: typed, typed: true }] : [])], [filtered, offerTyped, typed]);

  useEffect(() => { setActive(0); }, [typed, list.models]);
  useEffect(() => {
    if (!open) return;
    const selected = options.findIndex((option) => option.id === value);
    if (selected >= 0 && !typed) setActive(selected);
    // Only when the list arrives or the picker opens, so typing does not jump the highlight.
    // oxlint-disable-next-line react/exhaustive-deps -- intentional: runs only when the list arrives or the picker opens; typing must not re-run it and move the highlight
  }, [open, list.models]);
  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
    const onPointer = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);

  const close = (focusTrigger = true) => {
    setOpen(false);
    setQuery("");
    if (focusTrigger) triggerRef.current?.focus();
  };
  const choose = (model: string) => {
    onChange(model);
    close();
  };
  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") { event.preventDefault(); setActive((index) => Math.min(options.length - 1, index + 1)); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setActive((index) => Math.max(0, index - 1)); }
    else if (event.key === "Home") { event.preventDefault(); setActive(0); }
    else if (event.key === "End") { event.preventDefault(); setActive(Math.max(0, options.length - 1)); }
    else if (event.key === "Enter") { event.preventDefault(); const option = options[active]; if (option) choose(option.id); else if (typed) choose(typed); }
    else if (event.key === "Escape") { event.preventDefault(); close(); }
    else if (event.key === "Tab") close(false);
  };

  const listId = `${id}-list`;
  const optionId = (index: number) => `${id}-option-${index}`;
  return (
    <div className="picker" ref={rootRef}>
      <span className="picker-label" id={`${id}-label`}>{label}</span>
      <button
        ref={triggerRef}
        type="button"
        className="picker-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={`${id}-label ${id}-value`}
        disabled={disabled || locked}
        onClick={() => (open ? close() : setOpen(true))}
        onKeyDown={(event) => { if (event.key === "ArrowDown" && !open) { event.preventDefault(); setOpen(true); } }}
      >
        <span id={`${id}-value`} className={value ? "mono" : "picker-placeholder"}>{value || "Choose a model"}</span>
        <svg className="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" /></svg>
      </button>
      {open && (
        <div className="picker-popover">
          <div className="picker-search">
            <input
              ref={searchRef}
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={options[active] ? optionId(active) : undefined}
              aria-label={`Search or type a ${label.toLowerCase()}`}
              placeholder="Search, or type a model name"
              value={query}
              spellCheck={false}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onSearchKey}
            />
            <button className="button" type="button" onClick={() => void fetchList()} disabled={list.state === "loading"}>Refresh</button>
          </div>
          <p className="picker-status" role="status">
            {list.state === "loading" ? "Asking the provider for its models…"
              : list.state === "error" ? list.message
                : list.state === "ready" ? `${filtered.length} of ${list.models.length} model${list.models.length === 1 ? "" : "s"}` : ""}
          </p>
          <ul className="picker-list" id={listId} role="listbox" aria-label={`${label} list`} ref={listRef}>
            {options.map((option, index) => (
              <li
                key={`${option.typed ? "typed" : "model"}-${option.id}`}
                id={optionId(index)}
                data-index={index}
                role="option"
                aria-selected={option.id === value}
                data-active={index === active}
                onPointerMove={() => setActive(index)}
                onClick={() => choose(option.id)}
              >
                {option.typed
                  ? <span>Use <span className="mono">“{option.id}”</span></span>
                  : <><span className="mono">{option.id}</span>{"detail" in option && option.detail && <small>{option.detail}</small>}</>}
              </li>
            ))}
            {!options.length && list.state !== "loading" && <li className="picker-empty" role="presentation">{list.state === "error" ? "Type a model name above to use it." : "No model matches."}</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
