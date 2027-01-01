import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import { playRedirect } from "@/lib/playRoute";
import { settingsRedirect } from "@/lib/settingsCategory";

export class NotFoundError extends Error {
  readonly isNotFound = true;
  constructor(message = "Not Found") {
    super(message);
    this.name = "NotFoundError";
  }
}

export function notFound(): never {
  throw new NotFoundError();
}

export interface AppRouterInstance {
  push(href: string, options?: { scroll?: boolean }): void;
  replace(href: string, options?: { scroll?: boolean }): void;
  back(): void;
  forward(): void;
  refresh(): void;
  prefetch(href: string): void;
}

interface LocationSnapshot {
  pathname: string;
  search: string;
  hash: string;
}

const ORIGIN_PLACEHOLDER = "http://eidolon.local";

function canMutateBrowserHistory(): boolean {
  if (typeof window === "undefined") return false;
  return window.location.protocol === "http:" || window.location.protocol === "https:";
}

/**
 * Normalizes routes identically to upstream `proxy.ts`, plus redirects `/` and `/index.html`
 * straight into `/conversations`.
 */
export function normalizeHref(rawHref: string): string {
  const url = new URL(rawHref || "/conversations", ORIGIN_PLACEHOLDER);
  let pathAndSearch = `${url.pathname}${url.search}`;

  if (url.pathname === "/" || url.pathname === "/index.html") {
    pathAndSearch = `/conversations${url.search}`;
  }

  // Mobile-only local assets & story corpus settings page lives under `/settings/assets`.
  if (url.pathname === "/settings/assets") {
    return `${pathAndSearch}${url.hash}`;
  }

  for (let i = 0; i < 2; i += 1) {
    const redirected = settingsRedirect(pathAndSearch) ?? playRedirect(pathAndSearch);
    if (!redirected || redirected === pathAndSearch) break;
    pathAndSearch = redirected;
  }

  return `${pathAndSearch}${url.hash}`;
}

function parseSnapshot(href: string): LocationSnapshot {
  const normalized = normalizeHref(href);
  const url = new URL(normalized, ORIGIN_PLACEHOLDER);
  return {
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
  };
}

// Memory fallback stack for WebViews loaded from `about:blank` or `file://` where History API throws SecurityError.
interface MemoryEntry {
  url: string;
  state: unknown;
}

const locationListeners = new Set<() => void>();
let historyPatched = false;
let origPushState: History["pushState"] | null = null;
let origReplaceState: History["replaceState"] | null = null;
let origBack: History["back"] | null = null;
let origForward: History["forward"] | null = null;

let memoryStack: MemoryEntry[] = [{ url: "/conversations", state: null }];
let memoryIndex = 0;
let usingMemoryHistory = false;

function notifyLocationChange(): void {
  for (const listener of Array.from(locationListeners)) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors.
    }
  }
}

function readCurrentHref(): string {
  if (typeof window === "undefined") return "/conversations";
  if (usingMemoryHistory || !canMutateBrowserHistory()) {
    return memoryStack[memoryIndex]?.url ?? "/conversations";
  }
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

function syncInitialBrowserUrl(): void {
  if (typeof window === "undefined") return;
  if (!canMutateBrowserHistory()) {
    usingMemoryHistory = true;
    memoryStack = [{ url: "/conversations", state: null }];
    memoryIndex = 0;
    return;
  }
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const normalized = normalizeHref(current);
  if (normalized !== current) {
    try {
      origReplaceState?.call(window.history, window.history.state, "", normalized);
    } catch {
      usingMemoryHistory = true;
      memoryStack = [{ url: normalized, state: null }];
      memoryIndex = 0;
    }
  }
}

function ensureHistoryPatched(): void {
  if (historyPatched || typeof window === "undefined") return;
  historyPatched = true;

  origPushState = window.history.pushState.bind(window.history);
  origReplaceState = window.history.replaceState.bind(window.history);
  origBack = window.history.back.bind(window.history);
  origForward = window.history.forward.bind(window.history);

  syncInitialBrowserUrl();

  window.history.pushState = function patchedPushState(
    data: unknown,
    unused: string,
    url?: string | URL | null,
  ): void {
    const nextHref = url != null ? normalizeHref(String(url)) : normalizeHref(readCurrentHref());
    if (!usingMemoryHistory && canMutateBrowserHistory()) {
      try {
        origPushState!.call(window.history, data, unused, nextHref);
        notifyLocationChange();
        return;
      } catch {
        usingMemoryHistory = true;
      }
    }
    memoryStack = memoryStack.slice(0, memoryIndex + 1);
    memoryStack.push({ url: nextHref, state: data ?? null });
    memoryIndex = memoryStack.length - 1;
    notifyLocationChange();
  };

  window.history.replaceState = function patchedReplaceState(
    data: unknown,
    unused: string,
    url?: string | URL | null,
  ): void {
    const nextHref = url != null ? normalizeHref(String(url)) : normalizeHref(readCurrentHref());
    if (!usingMemoryHistory && canMutateBrowserHistory()) {
      try {
        origReplaceState!.call(window.history, data, unused, nextHref);
        notifyLocationChange();
        return;
      } catch {
        usingMemoryHistory = true;
      }
    }
    memoryStack[memoryIndex] = { url: nextHref, state: data ?? null };
    notifyLocationChange();
  };

  window.history.back = function patchedBack(): void {
    if (usingMemoryHistory) {
      if (memoryIndex > 0) {
        memoryIndex -= 1;
        notifyLocationChange();
      }
      return;
    }
    origBack!.call(window.history);
  };

  window.history.forward = function patchedForward(): void {
    if (usingMemoryHistory) {
      if (memoryIndex < memoryStack.length - 1) {
        memoryIndex += 1;
        notifyLocationChange();
      }
      return;
    }
    origForward!.call(window.history);
  };

  window.addEventListener("popstate", () => {
    if (!usingMemoryHistory && canMutateBrowserHistory()) {
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      const normalized = normalizeHref(current);
      if (normalized !== current) {
        try {
          origReplaceState?.call(window.history, window.history.state, "", normalized);
        } catch {
          // Ignore if history cannot be mutated during popstate.
        }
      }
    }
    notifyLocationChange();
  });
}

/** Programmatic SPA navigation usable outside React components (e.g. `followRedirect`). */
export function navigateTo(href: string, replace = false): void {
  if (typeof window === "undefined") return;
  ensureHistoryPatched();
  const normalized = normalizeHref(href);
  if (replace) {
    window.history.replaceState(null, "", normalized);
  } else {
    window.history.pushState(null, "", normalized);
  }
}

interface RouterContextValue {
  location: LocationSnapshot;
  router: AppRouterInstance;
}

const RouterContext = createContext<RouterContextValue | null>(null);

export function RouterProvider({ children }: { children: ReactNode }) {
  ensureHistoryPatched();

  const [location, setLocation] = useState<LocationSnapshot>(() => parseSnapshot(readCurrentHref()));
  const [, setRefreshTick] = useState(0);

  useEffect(() => {
    const sync = () => {
      const next = parseSnapshot(readCurrentHref());
      setLocation((prev) =>
        prev.pathname === next.pathname && prev.search === next.search && prev.hash === next.hash
          ? prev
          : next,
      );
    };
    locationListeners.add(sync);
    sync();
    return () => {
      locationListeners.delete(sync);
    };
  }, []);

  const push = useCallback((href: string) => {
    navigateTo(href, false);
  }, []);

  const replace = useCallback((href: string) => {
    navigateTo(href, true);
  }, []);

  const back = useCallback(() => {
    window.history.back();
  }, []);

  const forward = useCallback(() => {
    window.history.forward();
  }, []);

  const refresh = useCallback(() => {
    setRefreshTick((n) => n + 1);
  }, []);

  const prefetch = useCallback((_href: string) => {
    // No-op in SPA bundle.
  }, []);

  const router = useMemo<AppRouterInstance>(
    () => ({ push, replace, back, forward, refresh, prefetch }),
    [push, replace, back, forward, refresh, prefetch],
  );

  const value = useMemo<RouterContextValue>(() => ({ location, router }), [location, router]);

  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

function useRouterContext(): RouterContextValue {
  const ctx = useContext(RouterContext);
  if (!ctx) {
    throw new Error("next/navigation hooks must be used within RouterProvider");
  }
  return ctx;
}

export function useRouter(): AppRouterInstance {
  return useRouterContext().router;
}

export function usePathname(): string {
  return useRouterContext().location.pathname;
}

export function useSearchParams(): URLSearchParams {
  const { search } = useRouterContext().location;
  return useMemo(() => new URLSearchParams(search), [search]);
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function useParams<T extends Record<string, string | string[] | undefined> = Record<string, string>>(): T {
  const pathname = usePathname();
  return useMemo(() => {
    const convMatch = /^\/conversation\/([^/]+)\/?$/.exec(pathname);
    if (convMatch) {
      return { characterId: safeDecode(convMatch[1]) } as unknown as T;
    }
    const settingsMatch = /^\/settings\/([^/]+)\/?$/.exec(pathname);
    if (settingsMatch) {
      return { category: safeDecode(settingsMatch[1]) } as unknown as T;
    }
    const playMatch = /^\/play\/([^/]+)\/?$/.exec(pathname);
    if (playMatch) {
      return { subpage: safeDecode(playMatch[1]) } as unknown as T;
    }
    return {} as T;
  }, [pathname]);
}
