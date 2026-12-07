import { forget } from "./toolbox";

export interface EdgeOptions {
  /** The localStorage key the chosen width is remembered under. */
  key: string;
  /** The width (px) before one is chosen, and after a reset. */
  initial: number;
  /** The narrowest (px) the box may be; it wins over `room` when there is less. */
  min: number;
  /** The widest (px) the box may be, however much room there is. */
  max: number;
  /** How wide (px) the box may be in the space it has now. */
  room(): number;
  /** 1 for a box left of its edge (dragging the edge right widens it), -1 for one right of it. */
  grows: 1 | -1;
  /** The class the body has while the edge is dragged. */
  dragClass: string;
  /** Lays the box out at `px`. */
  show(px: number): void;
  /** Every handle that shows the width to assistive technology. */
  handles(): Iterable<HTMLElement>;
  /** Called once a drag has ended. */
  dragged?(): void;
}

export interface ResizableEdge {
  /** Lets `handle` be dragged, or moved with the keyboard, to resize the box. */
  attach(handle: HTMLElement): void;
  /** Shows the chosen width again, within the room there is now. */
  refresh(): void;
  /** Goes back to the initial width and forgets the one chosen. */
  reset(): void;
}

/** How far (px) Left and Right move the edge. */
const STEP = 16;

/**
 * A box's width, set by dragging its edge (or by the keyboard on it) and remembered in
 * localStorage. Where there is less room the box is shown narrower than the width chosen,
 * which it takes back once there is room again.
 */
export function createResizableEdge(opts: EdgeOptions): ResizableEdge {
  if (!(opts.min <= opts.max) || !(opts.min <= opts.initial && opts.initial <= opts.max)) {
    throw new RangeError(`misag: ${opts.key} needs min <= initial <= max, not ${opts.min}, ${opts.initial}, ${opts.max}`);
  }
  /** The width last chosen or recalled: within `min` and `max`, but not necessarily the room there is now. */
  let chosen = opts.initial;
  /** The width the box is shown at. */
  let width = opts.initial;

  const widest = () => Math.max(opts.min, Math.min(opts.max, opts.room()));

  function label(handle: HTMLElement, max: number) {
    handle.setAttribute("aria-valuemin", String(opts.min));
    handle.setAttribute("aria-valuemax", String(max));
    handle.setAttribute("aria-valuenow", String(width));
    handle.setAttribute("aria-valuetext", `${width} pixels`);
  }

  /** Shows the box at `px`, kept within its limits and the room there is. */
  function showWidth(px: number) {
    const max = widest();
    width = Math.round(Math.min(max, Math.max(opts.min, px)));
    opts.show(width);
    for (const handle of opts.handles()) label(handle, max);
  }

  /** Shows the box at `px` and remembers that width. */
  function choose(px: number) {
    showWidth(px);
    chosen = width;
    try {
      localStorage.setItem(opts.key, String(width));
    } catch (err) {
      console.debug("misag: could not remember", opts.key, err);
    }
  }

  function recall(): number {
    let stored: string | null = null;
    try {
      stored = localStorage.getItem(opts.key);
    } catch (err) {
      console.debug("misag: could not recall", opts.key, err);
    }
    // Number() reads "" and " " as 0, which is no width anyone chose.
    const px = stored?.trim() ? Number(stored) : NaN;
    if (stored && !Number.isFinite(px)) console.debug("misag: ignoring the stored", opts.key, stored);
    return Number.isFinite(px) ? Math.min(opts.max, Math.max(opts.min, px)) : opts.initial;
  }

  function reset() {
    forget(opts.key);
    chosen = opts.initial;
    showWidth(chosen);
  }

  /** Left and Right move the edge; Home and End take the box to its narrowest and widest. */
  const keys: Record<string, () => number> = {
    ArrowLeft: () => width - STEP * opts.grows,
    ArrowRight: () => width + STEP * opts.grows,
    Home: () => opts.min,
    End: widest,
  };

  function attach(handle: HTMLElement) {
    label(handle, widest());
    handle.onpointerdown = (down) => {
      if (down.button !== 0) return;
      down.preventDefault();
      // Captured, the pointer's events come here wherever it goes, even outside the window,
      // and the capture is lost (ending the drag) once it is let go or cancelled.
      handle.setPointerCapture?.(down.pointerId);
      const start = width;
      const at = (e: MouseEvent) => start + opts.grows * (e.clientX - down.clientX);
      document.body.classList.add(opts.dragClass);
      const move = (e: MouseEvent) => showWidth(at(e));
      const up = (e: MouseEvent) => {
        showWidth(at(e));
        end();
      };
      const end = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        handle.removeEventListener("pointercancel", end);
        handle.removeEventListener("lostpointercapture", end);
        window.removeEventListener("blur", end);
        document.body.classList.remove(opts.dragClass);
        choose(width);
        opts.dragged?.();
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
      handle.addEventListener("pointercancel", end);
      handle.addEventListener("lostpointercapture", end);
      window.addEventListener("blur", end);
    };
    handle.onkeydown = (e) => {
      const to = keys[e.key];
      if (!to) return;
      e.preventDefault();
      choose(to());
    };
    handle.ondblclick = reset;
  }

  chosen = recall();
  showWidth(chosen);
  return { attach, refresh: () => showWidth(chosen), reset };
}
