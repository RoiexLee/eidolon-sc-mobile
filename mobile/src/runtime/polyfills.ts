// Runtime polyfills installed at the very top of the mobile entry point before any shared
// upstream `@/lib/*` modules evaluate.

import "react-native-url-polyfill/auto";
import "@formatjs/intl-supportedvaluesof/polyfill.js";

type Listener = (event: { type: string }) => void;

const listeners = new Map<string, Set<Listener>>();

// `frontend/src/lib/localOwnKeys.ts` calls `window.dispatchEvent(new Event(CHANGED))` and
// `window.addEventListener(...)`. Hermes does not provide browser `Event` or `window` event bus.
class ShimEvent {
  readonly type: string;
  constructor(type: string) {
    this.type = type;
  }
}

const g = globalThis as Record<string, unknown>;

if (typeof g.Event !== "function") {
  g.Event = ShimEvent;
}

if (typeof g.window !== "object" || g.window === null) {
  g.window = g;
}

const win = g.window as Record<string, unknown>;

if (typeof win.addEventListener !== "function") {
  win.addEventListener = (type: string, fn: Listener) => {
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(fn);
  };
}

if (typeof win.removeEventListener !== "function") {
  win.removeEventListener = (type: string, fn: Listener) => {
    listeners.get(type)?.delete(fn);
  };
}

if (typeof win.dispatchEvent !== "function") {
  win.dispatchEvent = (event: { type: string }) => {
    const set = listeners.get(event.type);
    if (!set) return true;
    for (const fn of Array.from(set)) {
      fn(event);
    }
    return true;
  };
}
