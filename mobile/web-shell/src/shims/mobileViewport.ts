// Mobile-only viewport & navigation depth helpers (zero intrusion into upstream `frontend/`):
// 1. Classifies in-shell routes into primary top-level tabs vs. secondary detail subpages so
//    mobile (< 768px) hides the bottom NavDock on secondary pages (conversation, settings/*, play/*)
//    just like native iOS/Android IM apps while keeping desktop/tablet layouts untouched.
// 2. Locks outer document scroll to (0, 0) and keeps the conversation message viewport pinned to
//    the latest message when the soft keyboard resizes the WebView container.

import { FIRST_LEVEL, isInShell } from "@/lib/navShell";

const PRIMARY_TAB_PATHS = new Set<string>(Object.values(FIRST_LEVEL));
const CONVERSATION_PATH_RE = /^\/conversation\/[^/]+\/?$/;
const STICK_TO_BOTTOM_THRESHOLD_PX = 96;

export interface MobileRouteFlags {
  /** True on any secondary page inside NavShell (conversation detail, settings/*, play/*). */
  isSubpage: boolean;
  /** True specifically on `/conversation/:characterId`. */
  isConversation: boolean;
}

function normalizePath(rawPath: string): string {
  const withoutQuery = (rawPath || "/").split(/[?#]/)[0] || "/";
  if (withoutQuery.length > 1 && withoutQuery.endsWith("/")) {
    return withoutQuery.slice(0, -1);
  }
  return withoutQuery;
}

/** Pure route classifier used by mobile CSS rules (Option A: hide bottom dock on all subpages). */
export function classifyMobileRoute(pathname: string): MobileRouteFlags {
  const path = normalizePath(pathname);
  const isConversation = CONVERSATION_PATH_RE.test(path);
  const isSubpage = isInShell(path) && !PRIMARY_TAB_PATHS.has(path);
  return { isSubpage, isConversation };
}

/** Syncs `data-mobile-subpage` and `data-mobile-in-conversation` onto `<html>`. */
export function applyMobileRouteAttributes(pathname: string): MobileRouteFlags {
  const flags = classifyMobileRoute(pathname);
  if (typeof document !== "undefined" && document.documentElement) {
    const root = document.documentElement;
    if (flags.isSubpage) {
      root.dataset.mobileSubpage = "1";
    } else {
      delete root.dataset.mobileSubpage;
    }
    if (flags.isConversation) {
      root.dataset.mobileInConversation = "1";
    } else {
      delete root.dataset.mobileInConversation;
    }
  }
  return flags;
}

function findMessageViewport(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]');
}

function distanceFromBottom(el: HTMLElement): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

/**
 * Installs listeners keeping outer scroll pinned at (0, 0) and preserving bottom-pinned message
 * scroll when the native soft keyboard shrinks the WebView height. Returns a cleanup function.
 */
export function installMobileViewportShim(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  let stickToBottom = true;
  let lastInnerHeight = window.innerHeight;
  let rafId = 0;
  const focusTimers = new Set<ReturnType<typeof setTimeout>>();

  const clearFocusTimers = (): void => {
    for (const timer of focusTimers) {
      clearTimeout(timer);
    }
    focusTimers.clear();
  };

  const scheduleSettle = (delayMs: number): void => {
    const timer = setTimeout(() => {
      focusTimers.delete(timer);
      lockOuterScroll();
      snapToBottomIfPinned();
    }, delayMs);
    focusTimers.add(timer);
  };

  const updateStickiness = (): void => {
    const viewport = findMessageViewport();
    if (!viewport) return;
    stickToBottom = distanceFromBottom(viewport) <= STICK_TO_BOTTOM_THRESHOLD_PX;
  };

  const lockOuterScroll = (): void => {
    if (window.scrollY !== 0 || document.documentElement.scrollTop !== 0) {
      window.scrollTo(0, 0);
    }
  };

  const snapToBottomIfPinned = (): void => {
    const viewport = findMessageViewport();
    if (!viewport || !stickToBottom) return;
    viewport.scrollTop = viewport.scrollHeight;
  };

  const onCaptureScroll = (event: Event): void => {
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.getAttribute("data-slot") === "message-scroller-viewport"
    ) {
      stickToBottom = distanceFromBottom(target) <= STICK_TO_BOTTOM_THRESHOLD_PX;
      return;
    }
    if (target === document || target === document.documentElement || target === document.body) {
      lockOuterScroll();
    }
  };

  const onViewportResize = (): void => {
    const nextHeight = window.innerHeight;
    const shrank = nextHeight < lastInnerHeight;
    lastInnerHeight = nextHeight;

    lockOuterScroll();
    if (shrank && stickToBottom) {
      snapToBottomIfPinned();
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        lockOuterScroll();
        snapToBottomIfPinned();
      });
    }
  };

  const onFocusIn = (): void => {
    updateStickiness();
    lockOuterScroll();
    clearFocusTimers();
    if (stickToBottom) {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        lockOuterScroll();
        snapToBottomIfPinned();
      });
    }
    // Guard against iOS WKWebView asynchronous scroll-to-reveal after keyboard focus.
    scheduleSettle(120);
    scheduleSettle(300);
  };

  document.addEventListener("scroll", onCaptureScroll, true);
  document.addEventListener("focusin", onFocusIn, true);
  window.addEventListener("resize", onViewportResize);
  window.visualViewport?.addEventListener("resize", onViewportResize);
  window.visualViewport?.addEventListener("scroll", lockOuterScroll);

  return () => {
    cancelAnimationFrame(rafId);
    clearFocusTimers();
    document.removeEventListener("scroll", onCaptureScroll, true);
    document.removeEventListener("focusin", onFocusIn, true);
    window.removeEventListener("resize", onViewportResize);
    window.visualViewport?.removeEventListener("resize", onViewportResize);
    window.visualViewport?.removeEventListener("scroll", lockOuterScroll);
  };
}
