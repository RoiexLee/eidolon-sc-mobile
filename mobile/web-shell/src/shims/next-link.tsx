import type { AnchorHTMLAttributes, MouseEvent, Ref } from "react";

import { isNativeWebView, openNativeUrl } from "../bridge/transportClient";
import { useRouter } from "./next-navigation";

type HrefObject = {
  pathname?: string | null;
  query?: Record<string, string | number | boolean | null | undefined>;
  hash?: string | null;
};

export type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & {
  href: string | HrefObject;
  replace?: boolean;
  prefetch?: boolean;
  scroll?: boolean;
  shallow?: boolean;
  locale?: string | false;
  ref?: Ref<HTMLAnchorElement>;
};

function resolveHref(href: string | HrefObject): string {
  if (typeof href === "string") return href;
  const pathname = href.pathname ?? "/";
  const params = new URLSearchParams();
  if (href.query) {
    for (const [k, v] of Object.entries(href.query)) {
      if (v !== undefined && v !== null) params.set(k, String(v));
    }
  }
  const search = params.toString();
  const hash = href.hash ? (href.hash.startsWith("#") ? href.hash : `#${href.hash}`) : "";
  return `${pathname}${search ? `?${search}` : ""}${hash}`;
}

function isExternalHref(href: string): boolean {
  return /^(https?:|mailto:|tel:)/i.test(href);
}

export default function NextLink({
  href,
  replace = false,
  prefetch: _prefetch,
  scroll: _scroll,
  shallow: _shallow,
  locale: _locale,
  onClick,
  target,
  download,
  ...rest
}: LinkProps) {
  const router = useRouter();
  const resolved = resolveHref(href);

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;

    const external = isExternalHref(resolved) || target === "_blank" || resolved.startsWith("/api/");
    if (external) {
      if (isNativeWebView()) {
        event.preventDefault();
        openNativeUrl(resolved);
      }
      return;
    }

    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      download !== undefined
    ) {
      return;
    }

    event.preventDefault();
    if (replace) {
      router.replace(resolved);
    } else {
      router.push(resolved);
    }
  };

  return <a {...rest} href={resolved} target={target} download={download} onClick={handleClick} />;
}
