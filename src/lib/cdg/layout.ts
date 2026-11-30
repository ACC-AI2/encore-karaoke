/**
 * Where the CD+G picture goes on the player's canvas: the largest whole-number
 * scale that fits, centred, so every CD+G pixel is the same square of device
 * pixels (crisp on a TV). Pure, so it is unit-tested.
 */
import { CDG_SCREEN } from "./decoder";

export interface CdgLayout {
  /** The canvas's backing size in device pixels. */
  canvasWidth: number;
  canvasHeight: number;
  /** Device pixels per CD+G pixel. A whole number unless the box is smaller than 288 x 192. */
  scale: number;
  /** The picture's rectangle on the canvas, in device pixels (whole numbers). */
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * `device` is the box in device pixels when the browser reports it exactly
 * (ResizeObserver's devicePixelContentBoxSize); otherwise pass the CSS size
 * and `dpr`, and it is rounded.
 */
export function cdgLayout(
  box: { width: number; height: number },
  dpr = 1,
  content: { width: number; height: number } = CDG_SCREEN.visible,
): CdgLayout {
  const ratio = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const canvasWidth = Math.max(0, Math.round(box.width * ratio));
  const canvasHeight = Math.max(0, Math.round(box.height * ratio));
  const fit = Math.min(canvasWidth / content.width, canvasHeight / content.height);
  // Below 1:1 a whole number can't fit: shrink smoothly instead (never on a real TV).
  const scale = fit >= 1 ? Math.floor(fit) : Math.max(0, fit);
  const width = Math.floor(content.width * scale);
  const height = Math.floor(content.height * scale);
  return {
    canvasWidth,
    canvasHeight,
    scale,
    x: Math.floor((canvasWidth - width) / 2),
    y: Math.floor((canvasHeight - height) / 2),
    width,
    height,
  };
}
