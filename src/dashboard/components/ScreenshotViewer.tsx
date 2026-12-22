import { useEffect, useRef, useState } from "react";

export interface ScreenshotImage {
  src: string;
  alt: string;
}

/**
 * Native dialog viewer for GitHub screenshots in the PR overview. Mirrors the
 * diagram viewer: fit-to-width plus 150/200/300% zoom in a scrollable region,
 * Escape/backdrop/Close dismissal, and native focus restoration to the trigger.
 */
export function ScreenshotViewer({ image, onClose }: { image?: ScreenshotImage; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [zoom, setZoom] = useState("100");
  const open = Boolean(image);

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    else if (!open && node.open) node.close();
  }, [open]);

  useEffect(() => {
    if (!open) setZoom("100");
  }, [open]);

  function handleClose() {
    setZoom("100");
    onClose();
  }

  return (
    <dialog
      ref={dialog}
      className="screenshot-viewer"
      aria-label={image ? `Screenshot: ${image.alt || "image"}` : "Screenshot"}
      onClose={handleClose}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const box = event.currentTarget.getBoundingClientRect();
        const outside = event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
        if (outside) event.currentTarget.close();
      }}
    >
      {image && (
        <>
          <div className="screenshot-viewer-heading">
            <strong>{image.alt || "Screenshot"}</strong>
            <select aria-label="Screenshot zoom" value={zoom} onChange={(event) => setZoom(event.target.value)}>
              <option value="100">Fit width</option>
              <option value="150">150%</option>
              <option value="200">200%</option>
              <option value="300">300%</option>
            </select>
            <button className="button secondary" type="button" onClick={() => dialog.current?.close()}>Close</button>
          </div>
          <div className="screenshot-viewer-scroll" role="region" aria-label="Scrollable screenshot" tabIndex={0}>
            <img src={image.src} alt={image.alt || "Screenshot"} data-zoom={zoom} />
          </div>
        </>
      )}
    </dialog>
  );
}
