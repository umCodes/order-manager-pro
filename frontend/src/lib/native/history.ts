import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";

/**
 * Makes the phone's back button / back gesture work inside the app. The app
 * has no URLs: its screens are layers (an invoice, a customer, Settings, an
 * open window) stacked over the tabs. Each open layer gets one browser
 * history entry, so "back" pops the top layer instead of leaving the app.
 *
 * App reports its layers, top last, on every render (useHistoryLayers); the
 * history is kept in step with them: a layer opened pushes an entry, a layer
 * closed by the app's own buttons goes back over its entry (that popstate is
 * the app's own). A popstate the app didn't cause is the user going back:
 * the top layer's onBack runs — which may refuse (e.g. "Unsaved changes?"),
 * and then the entry is simply pushed again.
 *
 * How deep the app is comes from the entry the browser is actually on (its
 * state's appLayer), not from a count kept on the side, and nothing new is
 * pushed while the app's own "go back" is still on its way: going back is
 * asynchronous, so a screen closing and another opening at the same moment
 * used to push the new entry first and then step back over it. The app then
 * thought a screen had an entry that was gone, and the next back (or closing
 * a screen) went one step too far, out of the app, which reopens on the first
 * tab.
 */

export type HistoryLayer = { key: string; onBack: () => void };

let currentLayers: () => HistoryLayer[] = () => [];
let installed = false;
/** The appLayer of the entry the app started on (non-zero after a reload part-way in). */
let base = 0;
/** Set while the app's own history.go is on its way (cleared by its popstate, or a fallback timer). */
let ownBackTimer: number | null = null;

function entryLayer() {
  const layer = (history.state as { appLayer?: unknown } | null)?.appLayer;
  return typeof layer === "number" ? layer : 0;
}

/** How many layers the browser's current entry stands for. */
function depthNow() {
  return Math.max(0, entryLayer() - base);
}

function finishOwnBack() {
  if (ownBackTimer !== null) window.clearTimeout(ownBackTimer);
  ownBackTimer = null;
}

function sync() {
  // The app's own back hasn't landed yet: its popstate syncs again.
  if (ownBackTimer !== null) return;
  const wanted = currentLayers().length;
  let depth = depthNow();
  if (wanted > depth) {
    while (depth < wanted) {
      depth += 1;
      history.pushState({ appLayer: base + depth }, "");
    }
  } else if (wanted < depth) {
    // Should its popstate never come, carry on from wherever the browser is.
    ownBackTimer = window.setTimeout(() => {
      ownBackTimer = null;
      sync();
    }, 1000);
    history.go(wanted - depth);
  }
}

function install() {
  if (installed) return;
  installed = true;
  base = entryLayer();
  window.addEventListener("popstate", () => {
    if (ownBackTimer !== null) {
      finishOwnBack();
      sync();
      return;
    }
    const layers = currentLayers();
    if (layers.length > depthNow()) layers[layers.length - 1]?.onBack();
    // The layer may not have closed (a prompt opened instead): put its entry back.
    window.setTimeout(sync, 60);
  });
}

/** App calls this every render with its open layers, bottom first. */
export function useHistoryLayers(layers: HistoryLayer[]) {
  const ref = useRef(layers);
  useLayoutEffect(() => {
    ref.current = layers;
  });
  useEffect(() => {
    install();
    currentLayers = () => ref.current;
  }, []);
  const signature = layers.map((l) => l.key).join("|");
  useEffect(() => {
    sync();
  }, [signature]);
}

/** Goes back exactly as the phone's back button would (used by the edge swipe). */
export function requestBack() {
  if (depthNow() > 0) history.back();
}

/**
 * Pages that need a say before they're left by "back" (e.g. unsaved edits)
 * register their own back handler under their layer's key.
 */
const backHandlers = new Map<string, () => void>();

export function useBackHandler(key: string, handler: () => void) {
  const ref = useRef(handler);
  useLayoutEffect(() => {
    ref.current = handler;
  });
  useEffect(() => {
    const run = () => ref.current();
    backHandlers.set(key, run);
    return () => {
      if (backHandlers.get(key) === run) backHandlers.delete(key);
    };
  }, [key]);
}

export function backHandlerFor(key: string) {
  return backHandlers.get(key);
}

/**
 * Full screens a page opens inside itself (not one of App's own layers),
 * like a WhatsApp chat or the templates screen. Without an entry of their
 * own, "back" on one of these went past the app's history: on the Messages
 * tab that left the app (a home-screen app closes, and opens again fresh on
 * the first tab), and from a customer it closed the whole customer page.
 *
 * A screen is open while the component calling useHistoryScreen is mounted.
 * App adds them to its layers: "tab" ones (opened from a tab's own page)
 * under the invoice/customer layers, "top" ones (opened over one of those,
 * e.g. a chat from a customer) above them.
 */
export type HistoryScreenLevel = "tab" | "top";
type HistoryScreen = HistoryLayer & { id: number; level: HistoryScreenLevel };

let screens: HistoryScreen[] = [];
let nextScreenId = 1;
const screenListeners = new Set<() => void>();

function setScreens(next: HistoryScreen[]) {
  screens = next;
  screenListeners.forEach((listener) => listener());
}

export function useHistoryScreen(key: string, level: HistoryScreenLevel, onBack: () => void) {
  const ref = useRef(onBack);
  useLayoutEffect(() => {
    ref.current = onBack;
  });
  useEffect(() => {
    const id = nextScreenId++;
    setScreens([...screens, { id, key, level, onBack: () => ref.current() }]);
    return () => setScreens(screens.filter((screen) => screen.id !== id));
  }, [key, level]);
}

function subscribeScreens(listener: () => void) {
  screenListeners.add(listener);
  return () => {
    screenListeners.delete(listener);
  };
}

/** App: the open screens, oldest first. */
export function useHistoryScreens(): readonly HistoryScreen[] {
  return useSyncExternalStore(subscribeScreens, () => screens);
}
