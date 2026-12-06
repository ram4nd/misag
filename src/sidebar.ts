import { createResizableEdge } from "./resizableEdge";
import { remember, remembered } from "./toolbox";

/** Whether the sidebar is collapsed, in localStorage. */
const SIDEBAR_KEY = "misag.sidebarCollapsed";
/** The sidebar's width (px) in localStorage, and its default and limits. */
const SIDEBAR_WIDTH_KEY = "misag.sidebarWidth";
const SIDEBAR_WIDTH = 240;
const SIDEBAR_MIN = 160;
const SIDEBAR_MAX = 600;
/** The narrowest (px) the sidebar may squeeze the terminals to. */
const TERMINALS_MIN = 320;

export interface SidebarOptions {
  sidebar: HTMLElement;
  /** The sidebar's edge, dragged (or moved with the keyboard) to resize it. */
  resizer: HTMLElement;
  /** Removes the window listener when aborted. */
  signal: AbortSignal;
  /** Fits the shown terminal, once the edge is let go. */
  fitShown(): void;
  /** Gives the keyboard back to the active terminal. */
  focusActive(): void;
}

export interface Sidebar {
  setCollapsed(collapsed: boolean): void;
  collapsed(): boolean;
  /** Puts the sidebar back at its default width and forgets the one chosen. */
  resetWidth(): void;
}

/** Shows the sidebar collapsed or not and at the width remembered, and lets its edge be moved. */
export function createSidebar(opts: SidebarOptions): Sidebar {
  const { sidebar, resizer } = opts;

  function setCollapsed(collapsed: boolean) {
    document.body.classList.toggle("sidebar-collapsed", collapsed);
    remember(SIDEBAR_KEY, collapsed);
  }

  const edge = createResizableEdge({
    key: SIDEBAR_WIDTH_KEY,
    initial: SIDEBAR_WIDTH,
    min: SIDEBAR_MIN,
    max: SIDEBAR_MAX,
    room: () => window.innerWidth - TERMINALS_MIN,
    grows: 1,
    dragClass: "resizing-sidebar",
    show: (px) => sidebar.style.setProperty("--sidebar-width", `${px}px`),
    handles: () => [resizer],
    // While the body has the `resizing-sidebar` class, the terminals are not fitted at
    // every move (see the ResizeObserver in main.ts); they are once it is let go.
    dragged() {
      opts.fitShown();
      opts.focusActive();
    },
  });

  setCollapsed(remembered(SIDEBAR_KEY));
  edge.attach(resizer);
  window.addEventListener("resize", edge.refresh, { signal: opts.signal });

  return { setCollapsed, collapsed: () => document.body.classList.contains("sidebar-collapsed"), resetWidth: edge.reset };
}
