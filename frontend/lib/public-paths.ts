/** Routes reachable without a session, including token-protected share viewers. */
export const PUBLIC_PATHS = [
  "/login",
  "/print",
  "/contact-admin",
  "/share",
  "/privacy",
] as const;

export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.some(
    (path) => pathname === path || pathname.startsWith(`${path}/`),
  );
}

/** Resolve browser URL syntax before checking the destination for router.replace. */
export function sanitizeNextPath(
  next: string | null | undefined,
  origin: string,
): string {
  if (!next?.startsWith("/")) return "/";
  try {
    const url = new URL(next, origin);
    if (
      url.origin !== origin ||
      url.pathname.startsWith("//") ||
      url.pathname === "/login" ||
      url.pathname.startsWith("/login/")
    ) {
      return "/";
    }
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
}

export function buildLoginRedirectUrl(
  pathname: string,
  search = "",
  hash = "",
  reason?: "session_expired",
): string {
  const params = new URLSearchParams();
  if (reason) params.set("reason", reason);
  const target = pathname + search + hash;
  if (!isPublicPath(pathname) && target && target !== "/") {
    params.set("next", target);
  }
  return params.size ? `/login?${params}` : "/login";
}
