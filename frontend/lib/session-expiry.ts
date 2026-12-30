const SESSION_PATH = "/api/v1/auth/me";
const PASSIVE_CHECK_COOLDOWN_MS = 10_000;
const CHANNEL = "wikihub-auth-session";
const STORAGE_KEY = "wikihub:auth-session-event";
const MAX_SEEN_EVENTS = 20;
const senderId = Math.random().toString(36).slice(2);

type SessionEvent = "session_expired" | "logged_out" | "session_renewed";
type CheckResult = "valid" | "expired" | "indeterminate" | "skipped";

interface MonitorCallbacks {
  onExpired: () => void;
  onSessionValid?: (expiresAt: string | null) => void;
}

interface Monitor extends MonitorCallbacks {
  expired: boolean;
  generation: number;
  lastVerified: number;
  pending?: Promise<CheckResult>;
}

let active: Monitor | undefined;

export function sameOriginPath(path: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    const url = new URL(path, window.location.origin);
    return url.origin === window.location.origin
      ? url.pathname.replace(/\/+$/, "")
      : null;
  } catch {
    return null;
  }
}

export function shouldTriggerSessionCheck(
  path: string,
  options?: {
    token?: string | null;
    headers?: HeadersInit;
    credentials?: RequestCredentials;
    skipSessionCheck?: boolean;
  },
): boolean {
  const pathname = sameOriginPath(path);
  if (
    !pathname?.startsWith("/api/v1/") ||
    options?.skipSessionCheck ||
    options?.credentials === "omit" ||
    options?.token != null ||
    new Headers(options?.headers).has("Authorization")
  )
    return false;

  // These requests can reject a password, challenge or share key independently
  // of the browser's session cookie.
  return (
    pathname !== "/api/v1/auth/login" &&
    pathname !== "/api/v1/auth/logout" &&
    pathname !== "/api/v1/users/me/password" &&
    pathname !== "/api/v1/auth/2fa" &&
    !pathname.startsWith("/api/v1/auth/2fa/") &&
    pathname !== "/api/v1/public" &&
    !pathname.startsWith("/api/v1/public/")
  );
}

export function registerSessionExpiryMonitor(
  callbacks: MonitorCallbacks,
): () => void {
  const monitor: Monitor = {
    ...callbacks,
    expired: false,
    generation: 0,
    lastVerified: -Infinity,
  };
  active = monitor;
  return () => {
    if (active === monitor) active = undefined;
  };
}

function expire(monitor: Monitor) {
  monitor.expired = true;
  broadcastSessionEvent("session_expired");
  monitor.onExpired();
}

async function check(monitor: Monitor, gen: number): Promise<CheckResult> {
  let response: Response | null;
  try {
    response = await fetch(SESSION_PATH, {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
  } catch {
    response = null;
  }

  const data =
    response?.status === 200 ? await response.json().catch(() => null) : null;
  // The cookie may have changed while fetching or reading the response.
  if (active !== monitor || monitor.expired || monitor.generation !== gen)
    return "skipped";
  if (response?.status === 401) {
    expire(monitor);
    return "expired";
  }
  if (response?.status !== 200) return "indeterminate";

  monitor.lastVerified = Date.now();
  monitor.onSessionValid?.(
    typeof data?.session_expires_at === "string"
      ? data.session_expires_at
      : null,
  );
  return "valid";
}

export function verifyCurrentSession(options?: {
  force?: boolean;
  supersede?: boolean;
}): Promise<CheckResult> {
  const monitor = active;
  if (!monitor || monitor.expired) return Promise.resolve("skipped");
  if (options?.supersede) {
    monitor.generation += 1;
    monitor.pending = undefined;
  } else {
    if (monitor.pending) return monitor.pending;
    if (
      !options?.force &&
      Date.now() - monitor.lastVerified < PASSIVE_CHECK_COOLDOWN_MS
    ) {
      return Promise.resolve("skipped");
    }
  }
  const gen = monitor.generation;
  monitor.pending = check(monitor, gen).finally(() => {
    if (monitor.generation === gen) monitor.pending = undefined;
  });
  return monitor.pending;
}

export async function notifySessionAuthFailure(_source?: {
  path?: string;
}): Promise<void> {
  // Even a /me failure can belong to a session from before the last sign-in.
  await verifyCurrentSession({ force: true });
}

export function notifySessionRenewed(): void {
  broadcastSessionEvent("session_renewed");
  void verifyCurrentSession({ force: true, supersede: true });
}

function openChannel(): BroadcastChannel | undefined {
  try {
    return new BroadcastChannel(CHANNEL);
  } catch {
    // Unavailable or blocked. Storage events still work in many browsers.
    return undefined;
  }
}

export function broadcastSessionEvent(type: SessionEvent): void {
  if (typeof window === "undefined") return;
  const event = { type, ts: Date.now(), senderId };
  const channel = openChannel();
  try {
    channel?.postMessage(event);
  } catch {
    // A channel failure must not interrupt sign-out.
  } finally {
    channel?.close();
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(event));
  } catch {
    // Storage may be blocked or full.
  }
}

export function subscribeCrossTabSessionEvents(
  onEvent: (type: SessionEvent) => void,
): () => void {
  const channel = openChannel();
  const seen = new Set<string>();

  function receive(
    event: { type?: unknown; ts?: unknown; senderId?: unknown } | null,
  ) {
    if (
      !event ||
      typeof event.senderId !== "string" ||
      !event.senderId ||
      event.senderId === senderId ||
      !Number.isFinite(event.ts) ||
      (event.type !== "session_expired" &&
        event.type !== "logged_out" &&
        event.type !== "session_renewed")
    )
      return;
    // BroadcastChannel and storage normally deliver the same event twice.
    const id = JSON.stringify([event.senderId, event.ts, event.type]);
    if (seen.has(id)) return;
    if (seen.size === MAX_SEEN_EVENTS) seen.delete(seen.values().next().value!);
    seen.add(id);
    onEvent(event.type);
  }

  if (channel) channel.onmessage = (message) => receive(message.data);
  function onStorage(event: StorageEvent) {
    if (event.key !== STORAGE_KEY || !event.newValue) return;
    let payload;
    try {
      payload = JSON.parse(event.newValue);
    } catch {
      return;
    }
    receive(payload);
  }
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener("storage", onStorage);
    channel?.close();
  };
}
