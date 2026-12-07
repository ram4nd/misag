import { createResizableEdge, type ResizableEdge } from "./resizableEdge";

/** The localStorage key the flow editor's side panel width (px) is remembered under. */
export const FLOW_PANEL_WIDTH_KEY = "misag.flowPanelWidth";
/** The panel's width (px) before one is chosen. */
export const FLOW_PANEL_WIDTH = 300;
/** The panel's narrowest width (px). */
const FLOW_PANEL_MIN = 200;
/** The narrowest (px) the panel may squeeze the canvas to; the panel's own narrowest wins in a very narrow editor. */
const CANVAS_MIN = 240;

const handles = () => document.querySelectorAll<HTMLElement>(".flow-editor .side-resizer");

/**
 * The room for the panel in the editor shown (its workspace is laid out), or else in the
 * window: an upper bound, as the sidebar shares the window, until an editor is laid out and refitted.
 */
function room(): number {
  for (const handle of handles()) {
    const workspace = handle.parentElement;
    if (workspace && workspace.clientWidth > 0) return workspace.clientWidth - CANVAS_MIN;
  }
  return window.innerWidth - CANVAS_MIN;
}

/** One width for every flow editor, set on the root as `--flow-panel-width`. */
let edge: ResizableEdge | null = null;

function panelEdge(): ResizableEdge {
  if (!edge) {
    edge = createResizableEdge({
      key: FLOW_PANEL_WIDTH_KEY,
      initial: FLOW_PANEL_WIDTH,
      min: FLOW_PANEL_MIN,
      max: Infinity,
      room,
      grows: -1,
      dragClass: "resizing-flow-panel",
      show: (px) => document.documentElement.style.setProperty("--flow-panel-width", `${px}px`),
      handles,
    });
  }
  return edge;
}

/**
 * Refits the panel whenever the window is resized, until `signal` aborts (the app's
 * lifetime, see `boot` in main.ts). The width itself is shared by every editor, which come and go.
 */
export function watchFlowPanelRoom(signal: AbortSignal) {
  window.addEventListener("resize", () => edge?.refresh(), { signal });
}

/** Lets `handle`, the flow panel's left edge, be dragged (or moved with the keyboard) to resize the panel. */
export function makeFlowPanelResizable(handle: HTMLElement) {
  panelEdge().attach(handle);
}

/** Fits the panel into the editor shown, whose room may have changed while it was hidden (the sidebar's width, say). */
export function refitFlowPanel() {
  panelEdge().refresh();
}
