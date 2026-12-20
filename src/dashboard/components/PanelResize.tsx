import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";

export function usePanelWidth(name: string) {
  const key = `ogr-panel-width-${name}`;
  const [width, setWidth] = useState<number | undefined>(() => {
    try {
      const saved = Number(window.localStorage.getItem(key));
      return Number.isFinite(saved) && saved > 0 ? saved : undefined;
    } catch { return undefined; }
  });
  function resize(next: number | undefined, persist = false) {
    setWidth(next);
    if (!persist) return;
    try {
      if (next === undefined) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, String(next));
    } catch { /* Resizing still works with storage turned off. */ }
  }
  return { width, resize };
}

export function PanelResize({ panelId, label, min, max, fraction, onResize }: {
  panelId: string;
  label: string;
  min: number;
  max: number;
  fraction: number;
  onResize: (width: number | undefined, persist?: boolean) => void;
}) {
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; initial: number; next?: number }>(undefined);
  const [values, setValues] = useState({ width: min, max });
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const panel = document.getElementById(panelId);
    const parent = handle.current?.parentElement;
    if (!panel || !parent) return;
    const update = () => {
      const limit = Math.max(min, Math.min(max, Math.floor(parent.getBoundingClientRect().width * fraction)));
      const width = Math.max(min, Math.min(limit, Math.round(panel.getBoundingClientRect().width)));
      setValues((current) => current.width === width && current.max === limit ? current : { width, max: limit });
    };
    const observer = new ResizeObserver(update);
    observer.observe(panel);
    observer.observe(parent);
    update();
    return () => observer.disconnect();
  }, [panelId, min, max, fraction]);

  const clamp = (width: number) => Math.round(Math.min(values.max, Math.max(min, width)));

  function move(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    current.next = clamp(current.initial + event.clientX - current.x);
    onResize(current.next);
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    drag.current = undefined;
    setDragging(false);
    if (current.next !== undefined) onResize(current.next, true);
  }

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    const delta = event.shiftKey ? 48 : 16;
    const next = event.key === "ArrowLeft" ? values.width - delta : event.key === "ArrowRight" ? values.width + delta
      : event.key === "Home" ? min : event.key === "End" ? values.max : undefined;
    if (next === undefined && event.key !== "Enter") return;
    event.preventDefault();
    event.stopPropagation();
    onResize(next === undefined ? undefined : clamp(next), true);
  }

  return (
    <div ref={handle} role="separator" className="panel-resize" aria-label={label} aria-controls={panelId}
      aria-orientation="vertical" aria-valuemin={min} aria-valuemax={values.max} aria-valuenow={values.width} aria-valuetext={`${values.width} pixels`}
      data-dragging={dragging} tabIndex={0} title={`${label}. Drag or use the arrow keys. Double-click or press Enter to reset.`}
      onKeyDown={keyboard} onDoubleClick={() => onResize(undefined, true)}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, initial: values.width };
        setDragging(true);
      }}
      onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} />
  );
}
