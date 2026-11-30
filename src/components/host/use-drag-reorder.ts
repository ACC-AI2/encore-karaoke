"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";

/**
 * Drag to reorder a vertical list, with a mouse, a finger or a pen (pointer
 * events on a grip with `touch-action: none`). The list keeps its own DOM
 * order while dragging; rows slide out of the way with transforms, and the
 * new order shows at once on drop while `onMove` runs.
 *
 * Keyboard users reorder with the row's own up/down and "Play next" buttons;
 * this hook is the pointer path only. Escape cancels a drag.
 */

interface Slot {
  top: number;
  height: number;
}

interface DragState {
  id: string;
  from: number;
  over: number;
  dy: number;
  /** The dragged row's height: how far the others slide. */
  height: number;
}

export interface DragReorder {
  /** Ids in the order to draw them (the optimistic order just after a drop). */
  order: string[];
  dragging: string | null;
  listRef: React.RefObject<HTMLOListElement | null>;
  /** Spread on every grip, together with `data-drag-id={id}`. */
  grip: {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => void;
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => void;
    onPointerUp: (e: React.PointerEvent<HTMLElement>) => void;
    onPointerCancel: () => void;
    onLostPointerCapture: () => void;
  };
  /** Inline style for row `id` while a drag is on. */
  rowStyle(id: string): CSSProperties | undefined;
}

const EDGE = 56;
const SCROLL_STEP = 14;

function scrollParent(el: HTMLElement | null): HTMLElement | null {
  for (let node = el?.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight)
      return node;
  }
  return null;
}

export function useDragReorder({
  ids,
  disabled,
  onMove,
}: {
  ids: string[];
  disabled?: boolean;
  /** Place `id` before `beforeId` (null: last). */
  onMove: (id: string, beforeId: string | null) => Promise<unknown>;
}): DragReorder {
  const listRef = useRef<HTMLOListElement | null>(null);
  const [drag, setDragState] = useState<DragState | null>(null);
  const [optimistic, setOptimistic] = useState<string[] | null>(null);
  const slots = useRef<Slot[]>([]);
  const start = useRef(0);
  const lastY = useRef(0);
  const dragRef = useRef<DragState | null>(null);
  const setDrag = useCallback((next: DragState | null) => {
    dragRef.current = next;
    setDragState(next);
  }, []);

  // An optimistic order only stands while it names the same songs.
  const order =
    optimistic &&
    optimistic.length === ids.length &&
    [...optimistic].sort().join(",") === [...ids].sort().join(",")
      ? optimistic
      : ids;

  const listTop = () => listRef.current?.getBoundingClientRect().top ?? 0;

  const update = useCallback(
    (clientY: number) => {
      const d = dragRef.current;
      if (!d) return;
      const dy = clientY - listTop() - start.current;
      const s = slots.current[d.from];
      const centre = s.top + s.height / 2 + dy;
      let over = 0;
      slots.current.forEach((slot, j) => {
        if (j !== d.from && slot.top + slot.height / 2 < centre) over += 1;
      });
      setDrag({ ...d, dy, over });
    },
    [setDrag],
  );

  // Scroll the pane while a row is held near its top or bottom edge.
  const draggingId = drag?.id ?? null;
  useEffect(() => {
    if (!draggingId) return;
    let raf = 0;
    const loop = () => {
      const box = scrollParent(listRef.current);
      const top = box ? box.getBoundingClientRect().top : 0;
      const bottom = box ? box.getBoundingClientRect().bottom : window.innerHeight;
      const y = lastY.current;
      const step = y < top + EDGE ? -SCROLL_STEP : y > bottom - EDGE ? SCROLL_STEP : 0;
      if (step) {
        if (box) box.scrollTop += step;
        else window.scrollBy(0, step);
        update(y);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [draggingId, update]);

  const cancel = useCallback(() => setDrag(null), [setDrag]);

  useEffect(() => {
    if (!drag) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && cancel();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drag, cancel]);

  const grip = {
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      const id = e.currentTarget.dataset.dragId;
      if (!id || disabled || (e.pointerType === "mouse" && e.button !== 0)) return;
      const list = listRef.current;
      if (!list) return;
      const rows = order.map((rowId) =>
        list.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(rowId)}"]`),
      );
      if (rows.some((r) => !r)) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const top = listTop();
      slots.current = rows.map((r) => {
        const box = r!.getBoundingClientRect();
        return { top: box.top - top, height: box.height };
      });
      start.current = e.clientY - top;
      lastY.current = e.clientY;
      const from = order.indexOf(id);
      setDrag({ id, from, over: from, dy: 0, height: slots.current[from].height });
    },
    onPointerMove: (e: React.PointerEvent<HTMLElement>) => {
      if (!dragRef.current) return;
      lastY.current = e.clientY;
      update(e.clientY);
    },
    onPointerUp: () => {
      const d = dragRef.current;
      setDrag(null);
      if (!d || d.over === d.from) return;
      const next = order.filter((x) => x !== d.id);
      next.splice(d.over, 0, d.id);
      const before = next[d.over + 1] ?? null;
      setOptimistic(next);
      onMove(d.id, before).finally(() => setOptimistic(null));
    },
    onPointerCancel: cancel,
    onLostPointerCapture: () => {
      // Pointer capture can be lost without an up event (a system gesture).
      if (dragRef.current) cancel();
    },
  };

  const rowStyle = (id: string): CSSProperties | undefined => {
    if (!drag) return undefined;
    const i = order.indexOf(id);
    if (id === drag.id) {
      return {
        transform: `translateY(${drag.dy}px)`,
        position: "relative",
        zIndex: 10,
      };
    }
    const h = drag.height;
    let shift = 0;
    if (drag.from < i && i <= drag.over) shift = -h;
    else if (drag.over <= i && i < drag.from) shift = h;
    return { transform: `translateY(${shift}px)`, transition: "transform 160ms ease" };
  };

  return { order, dragging: draggingId, listRef, grip, rowStyle };
}
