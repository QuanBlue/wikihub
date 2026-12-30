import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api-client";
import {
  buildLoginRedirectUrl,
  isPublicPath,
  sanitizeNextPath,
} from "@/lib/public-paths";
import {
  broadcastSessionEvent,
  notifySessionAuthFailure,
  registerSessionExpiryMonitor,
  shouldTriggerSessionCheck,
  subscribeCrossTabSessionEvents,
  verifyCurrentSession,
} from "@/lib/session-expiry";

const key = "wikihub:auth-session-event";
const request = vi.fn<typeof fetch>();
const onExpired = vi.fn();
const onSessionValid = vi.fn();
let stop: (() => void) | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  request.mockReset();
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("BroadcastChannel", undefined);
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

describe("public routes and sign-in redirects", () => {
  it.each([
    null,
    undefined,
    "",
    "/login",
    "/login?foo=1",
    "/login/subpage",
    "/spaces/../login#anchor",
    "//evil.example",
    "/\\evil.example",
    "/spaces/..//evil.example",
    "https://evil.example",
    "//[",
  ])("discards an unsafe or missing return path %s", (next) => {
    expect(sanitizeNextPath(next, location.origin)).toBe("/");
  });

  it("preserves the local path, search and hash after normalization", () => {
    expect(sanitizeNextPath("/a/../spaces/ENG?q=b#top", location.origin)).toBe(
      "/spaces/ENG?q=b#top",
    );
  });

  it.each(["/login", "/print", "/contact-admin", "/share", "/privacy"])(
    "matches only %s and descendants",
    (path) => {
      expect(isPublicPath(path)).toBe(true);
      expect(isPublicPath(path + "/token")).toBe(true);
      expect(isPublicPath(path + "-private")).toBe(false);
      expect(buildLoginRedirectUrl(path, "?token=secret")).toBe("/login");
    },
  );

  it("encodes the whole destination and omits empty or home destinations", () => {
    expect(buildLoginRedirectUrl("")).toBe("/login");
    expect(buildLoginRedirectUrl("/")).toBe("/login");
    expect(buildLoginRedirectUrl("/", "?q=tea")).toBe(
      "/login?next=%2F%3Fq%3Dtea",
    );
    expect(
      buildLoginRedirectUrl("/page", "?q=a&b=1", "#top", "session_expired"),
    ).toBe("/login?reason=session_expired&next=%2Fpage%3Fq%3Da%26b%3D1%23top");
  });
});

describe("session check eligibility", () => {
  it.each([
    "/api/v1/auth/login?next=x",
    "/api/v1/auth/logout/",
    "/api/v1/auth/2fa",
    "/api/v1/auth/2fa/verify",
    "/api/v1/users/me/password",
    "/api/v1/public",
    "/api/v1/public/shares/key/verify",
    "/api/v1/public/nas/token/unlock",
    "/api/v2/pages",
    "/assets",
    "//storage.example/api/v1/files",
    "https://storage.example/file?signature=abc",
    "https://[",
  ])("ignores %s", (path) => {
    expect(shouldTriggerSessionCheck(path)).toBe(false);
  });

  it("allows same-origin API requests that use the cookie", () => {
    const path = "/api/v1/auth/me";
    expect(shouldTriggerSessionCheck(path)).toBe(true);
    expect(shouldTriggerSessionCheck(location.origin + path + "?a=1")).toBe(
      true,
    );
    expect(
      shouldTriggerSessionCheck("api/v1/auth/renew", { token: null }),
    ).toBe(true);
    expect(shouldTriggerSessionCheck(path, { token: "bearer" })).toBe(false);
    expect(shouldTriggerSessionCheck(path, { credentials: "omit" })).toBe(
      false,
    );
    expect(shouldTriggerSessionCheck(path, { skipSessionCheck: true })).toBe(
      false,
    );
    expect(
      shouldTriggerSessionCheck(path, {
        headers: [["authorization", "Basic a"]],
      }),
    ).toBe(false);
    expect(
      shouldTriggerSessionCheck(path, {
        headers: new Headers({ Authorization: "" }),
      }),
    ).toBe(false);
  });

  it("ignores server requests and broadcasts", () => {
    vi.stubGlobal("window", undefined);
    expect(shouldTriggerSessionCheck("/api/v1/pages")).toBe(false);
    broadcastSessionEvent("session_renewed");
  });
});

describe("authoritative checks", () => {
  it("makes no request outside a monitor lifecycle", async () => {
    await notifySessionAuthFailure();
    await notifySessionAuthFailure({ path: "/api/v1/auth/me" });
    expect(await verifyCurrentSession({ force: true })).toBe("skipped");
    expect(request).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("coalesces concurrent signals, throttles passive checks only after success, and updates expiry", async () => {
    vi.useFakeTimers();
    const expiry = "2030-10-12T00:00:00Z";
    stop = registerSessionExpiryMonitor({ onExpired, onSessionValid });
    request
      .mockResolvedValueOnce(Response.json({ session_expires_at: expiry }))
      .mockResolvedValueOnce(Response.json({ session_expires_at: 123 }))
      .mockResolvedValueOnce(new Response("invalid JSON"));
    const first = verifyCurrentSession();
    expect(verifyCurrentSession({ force: true })).toBe(first);
    await Promise.all([
      first,
      notifySessionAuthFailure({ path: "/api/v1/ai/chat" }),
    ]);
    expect(await first).toBe("valid");
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/api/v1/auth/me", {
      method: "GET",
      credentials: "include",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    expect(onSessionValid).toHaveBeenCalledWith(expiry);
    vi.advanceTimersByTime(9999);
    expect(await verifyCurrentSession()).toBe("skipped");
    vi.advanceTimersByTime(1);
    expect(await verifyCurrentSession()).toBe("valid");
    await notifySessionAuthFailure();
    expect(onSessionValid.mock.calls).toEqual([[expiry], [null], [null]]);
    expect(onExpired).not.toHaveBeenCalled();
  });

  it("expires once on a confirmed 401 and suppresses subsequent checks", async () => {
    stop = registerSessionExpiryMonitor({ onExpired });
    request.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(await verifyCurrentSession()).toBe("expired");
    await notifySessionAuthFailure({ path: "/api/v1/auth/me" });
    expect(await verifyCurrentSession()).toBe("skipped");
    expect(request).toHaveBeenCalledTimes(1);
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      type: "session_expired",
    });
  });

  it("rechecks the current cookie when an old /me request returns 401 after sign-in", async () => {
    const old = Promise.withResolvers<Response>();
    request
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(Response.json({ session_expires_at: "new" }));
    const unregister = registerSessionExpiryMonitor({ onExpired });
    const previous = api.get("/api/v1/auth/me");
    unregister();
    stop = registerSessionExpiryMonitor({ onExpired, onSessionValid });
    old.resolve(new Response(null, { status: 401 }));
    await expect(previous).rejects.toMatchObject({ status: 401 });
    await vi.waitFor(() => expect(onSessionValid).toHaveBeenCalledWith("new"));
    expect(request).toHaveBeenCalledTimes(2);
    expect(onExpired).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("keeps the new check pending when a superseded request fails offline", async () => {
    const old = Promise.withResolvers<Response>();
    const fresh = Promise.withResolvers<Response>();
    request.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    stop = registerSessionExpiryMonitor({ onExpired });
    const first = verifyCurrentSession();
    const second = verifyCurrentSession({ supersede: true });
    old.reject(new TypeError("offline"));
    expect(await first).toBe("skipped");
    expect(verifyCurrentSession({ force: true })).toBe(second);
    fresh.resolve(Response.json({}));
    expect(await second).toBe("valid");
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("isolates late responses and cleanup from a replacement monitor", async () => {
    const cleanup = registerSessionExpiryMonitor({ onExpired });
    request
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({}));
    const pending = verifyCurrentSession();
    stop = registerSessionExpiryMonitor({ onExpired });
    cleanup();
    expect(await pending).toBe("skipped");
    expect(await verifyCurrentSession()).toBe("valid");
    expect(onExpired).not.toHaveBeenCalled();
  });

  it("keeps the session on permission, service and transport failures", async () => {
    stop = registerSessionExpiryMonitor({ onExpired, onSessionValid });
    request
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError("offline"));
    for (let i = 0; i < 3; i++)
      expect(await verifyCurrentSession()).toBe("indeterminate");
    expect(onExpired).not.toHaveBeenCalled();
    expect(onSessionValid).not.toHaveBeenCalled();
  });
});

describe("cross-tab notifications", () => {
  function storage(newValue: string | null, name = key) {
    window.dispatchEvent(new StorageEvent("storage", { key: name, newValue }));
  }

  it("publishes on both transports and ignores self, duplicate and malformed events", () => {
    const channels: Channel[] = [];
    class Channel {
      postMessage = vi.fn();
      close = vi.fn();
      onmessage!: (event: MessageEvent) => void;
      constructor(public name: string) {
        channels.push(this);
      }
    }
    vi.stubGlobal("BroadcastChannel", Channel);
    const receive = vi.fn();
    const unsubscribe = subscribeCrossTabSessionEvents(receive);
    broadcastSessionEvent("logged_out");
    const [listener, sender] = channels;
    expect(listener.name).toBe("wikihub-auth-session");
    const own = JSON.parse(localStorage.getItem(key)!);
    expect(own).toEqual({
      type: "logged_out",
      ts: expect.any(Number),
      senderId: expect.any(String),
    });
    expect(sender.postMessage).toHaveBeenCalledWith(own);
    expect(sender.close).toHaveBeenCalledOnce();

    const peer = { ...own, senderId: "peer" };
    for (const data of [
      own,
      null,
      {},
      { ...peer, senderId: "" },
      { ...peer, ts: "bad" },
      { ...peer, type: "bogus" },
    ]) {
      listener.onmessage(new MessageEvent("message", { data }));
    }
    storage(null);
    storage("bad JSON");
    storage(JSON.stringify(peer), "other");
    expect(receive).not.toHaveBeenCalled();
    listener.onmessage(new MessageEvent("message", { data: peer }));
    const renewal = { ...peer, type: "session_renewed" };
    storage(JSON.stringify(renewal));
    storage(JSON.stringify(peer));
    listener.onmessage(new MessageEvent("message", { data: renewal }));
    expect(receive.mock.calls).toEqual([["logged_out"], ["session_renewed"]]);
    unsubscribe();
    expect(listener.close).toHaveBeenCalledOnce();
    storage(JSON.stringify({ ...peer, type: "session_expired" }));
    expect(receive).toHaveBeenCalledTimes(2);
  });

  it("evicts only the oldest notification after 20 distinct events", () => {
    const receive = vi.fn();
    const unsubscribe = subscribeCrossTabSessionEvents(receive);
    const deliver = (ts: number) =>
      storage(JSON.stringify({ senderId: "peer", type: "logged_out", ts }));
    for (let i = 0; i <= 20; i++) deliver(i);
    deliver(1);
    expect(receive).toHaveBeenCalledTimes(21);
    deliver(0);
    expect(receive).toHaveBeenCalledTimes(22);
    unsubscribe();
  });

  it("uses storage alone if channels are unavailable", () => {
    const receive = vi.fn();
    const unsubscribe = subscribeCrossTabSessionEvents(receive);
    broadcastSessionEvent("logged_out");
    expect(localStorage.getItem(key)).toContain("logged_out");
    storage(
      JSON.stringify({ senderId: "peer", ts: 10, type: "session_expired" }),
    );
    expect(receive).toHaveBeenCalledWith("session_expired");
    unsubscribe();
  });

  it("tolerates failures of both transports", () => {
    const close = vi.fn();
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        postMessage() {
          throw new Error("blocked");
        }
        close = close;
      },
    );
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    broadcastSessionEvent("session_expired");
    expect(close).toHaveBeenCalledOnce();
  });
});
