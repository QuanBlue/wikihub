import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SessionMonitor } from "@/components/auth/session-monitor";
import { api } from "@/lib/api-client";
import {
  notifySessionAuthFailure,
  verifyCurrentSession,
} from "@/lib/session-expiry";

const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  usePathname: () => location.pathname,
  useRouter: () => router,
}));

const request = vi.fn<typeof fetch>();
const hour = 3_600_000;
const expiry = (ms: number) => new Date(Date.now() + ms).toISOString();
const valid = (session_expires_at: string | null) =>
  Response.json({ session_expires_at });
const unauthorized = () => new Response(null, { status: 401 });

function mount(sessionExpiresAt?: string | null) {
  const client = new QueryClient();
  const view = (deadline?: string | null) => (
    <QueryClientProvider client={client}>
      <SessionMonitor sessionExpiresAt={deadline} />
    </QueryClientProvider>
  );
  const { rerender, unmount } = render(view(sessionExpiresAt));
  return {
    client,
    unmount,
    update: (deadline?: string | null) => rerender(view(deadline)),
  };
}

function peer(type: string) {
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: "wikihub:auth-session-event",
      newValue: JSON.stringify({ type, senderId: "peer", ts: Date.now() }),
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  request.mockReset();
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("BroadcastChannel", undefined);
  history.replaceState(null, "", "/spaces/ENG");
});

afterEach(() => {
  history.replaceState(null, "", "/");
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("SessionMonitor", () => {
  it("ignores a stale success while verifying a peer logout", async () => {
    const old = Promise.withResolvers<Response>();
    const fresh = Promise.withResolvers<Response>();
    request.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    mount();
    const first = verifyCurrentSession();
    peer("logged_out");
    expect(request).toHaveBeenCalledTimes(2);
    old.resolve(valid(expiry(hour)));
    expect(await first).toBe("skipped");
    expect(router.replace).not.toHaveBeenCalled();
    fresh.resolve(unauthorized());
    await vi.advanceTimersByTimeAsync(0);
    expect(router.replace).toHaveBeenCalledOnce();
  });

  it.each(["peer", "local"])(
    "ignores a stale 401 and replaces the deadline after a %s renewal",
    async (source) => {
      const old = Promise.withResolvers<Response>();
      request.mockReturnValueOnce(old.promise);
      mount(expiry(1000));
      const first = verifyCurrentSession();
      if (source === "local") {
        request.mockResolvedValueOnce(new Response(null, { status: 204 }));
      }
      request
        .mockResolvedValueOnce(valid(expiry(5000)))
        .mockResolvedValueOnce(unauthorized());
      if (source === "local") {
        await api.post("/api/v1/auth/renew");
        expect(
          JSON.parse(localStorage.getItem("wikihub:auth-session-event")!),
        ).toMatchObject({ type: "session_renewed" });
      } else {
        peer("session_renewed");
      }
      await vi.advanceTimersByTimeAsync(0);
      const count = source === "local" ? 3 : 2;
      expect(request).toHaveBeenCalledTimes(count);
      old.resolve(unauthorized());
      expect(await first).toBe("skipped");
      await vi.advanceTimersByTimeAsync(5999);
      expect(request).toHaveBeenCalledTimes(count);
      expect(router.replace).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(count + 1);
      expect(router.replace).toHaveBeenCalledOnce();
    },
  );

  it("caps deadline retries at one minute and resets the delay on a new expiry", async () => {
    const unavailable = () => new Response(null, { status: 503 });
    request
      .mockResolvedValueOnce(unavailable())
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(valid(expiry(170_000)))
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValueOnce(unauthorized());
    mount(expiry(0));
    // First deadline at 1s, successful retry at 166s, new deadline at 171s.
    const delays = [1000, 15_000, 30_000, 60_000, 60_000, 5000, 15_000];
    for (const [i, delay] of delays.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(request).toHaveBeenCalledTimes(i);
      expect(router.replace).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(i + 1);
    }
    expect(router.replace).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(hour);
    expect(request).toHaveBeenCalledTimes(delays.length);
  });

  it("does not schedule a retry after unmounting during a deadline check", async () => {
    const pending = Promise.withResolvers<Response>();
    request.mockReturnValueOnce(pending.promise);
    const { unmount } = mount(expiry(-1000));
    expect(request).toHaveBeenCalledOnce();
    unmount();
    pending.resolve(new Response(null, { status: 503 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["visibilitychange", "focus", "online", "pageshow"])(
    "bypasses the passive cooldown on %s when waking at the deadline",
    async (event) => {
      const deadline = expiry(2000);
      request
        .mockResolvedValueOnce(valid(deadline))
        .mockResolvedValueOnce(unauthorized());
      mount(deadline);
      await verifyCurrentSession();
      // Simulate a suspended tab whose timer has not fired yet.
      vi.setSystemTime(Date.now() + 3000);
      if (event === "visibilitychange") {
        vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
        document.dispatchEvent(new Event(event));
      } else if (event === "pageshow") {
        window.dispatchEvent(
          new PageTransitionEvent(event, { persisted: true }),
        );
      } else {
        window.dispatchEvent(new Event(event));
      }
      expect(request).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(router.replace).toHaveBeenCalledOnce();
    },
  );

  it("clears private state and redirects once with the current page, query and anchor", async () => {
    const { client } = mount();
    client.setQueryData(["private"], "cached");
    sessionStorage.setItem("wikihub:welcome-skipped:ann:phoenix", "1");
    history.replaceState(null, "", "/spaces/ENG/pages/guide?tab=1#intro");
    request.mockResolvedValueOnce(unauthorized());
    await notifySessionAuthFailure({ path: "/api/v1/messages/stream" });
    await notifySessionAuthFailure({ path: "/api/v1/auth/me" });
    expect(request).toHaveBeenCalledOnce();
    expect(sessionStorage.length).toBe(0);
    expect(client.getQueryData(["private"])).toBeUndefined();
    expect(router.replace).toHaveBeenCalledExactlyOnceWith(
      "/login?reason=session_expired&next=%2Fspaces%2FENG%2Fpages%2Fguide%3Ftab%3D1%23intro",
    );
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it("hops hourly to the deadline, then tracks a renewed expiry and overrides the passive cooldown", async () => {
    const timeout = vi.spyOn(window, "setTimeout");
    request
      .mockResolvedValueOnce(valid(expiry(2 * hour + 4000)))
      .mockResolvedValueOnce(unauthorized());
    mount(expiry(2 * hour));
    expect(timeout).toHaveBeenCalledWith(expect.any(Function), hour);
    await vi.advanceTimersByTimeAsync(2 * hour + 999);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledOnce();
    expect(router.replace).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3999);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(router.replace).toHaveBeenCalledOnce();
  });

  it("avoids a tight loop on past deadlines and discards a timer when the server removes expiry", async () => {
    const past = expiry(-5000);
    request
      .mockResolvedValueOnce(valid(past))
      .mockResolvedValueOnce(valid(null));
    const { update } = mount(past);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledOnce();
    update(expiry(5000));
    await verifyCurrentSession({ force: true });
    await vi.advanceTimersByTimeAsync(7000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("handles visible tabs, focus, restored pages and reconnects with a shared cooldown", async () => {
    request.mockImplementation(async () => valid(null));
    mount("invalid-date");
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: false }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(request).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    const triggers = [
      () => document.dispatchEvent(new Event("visibilitychange")),
      () => window.dispatchEvent(new Event("focus")),
      () =>
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true }),
        ),
      () => window.dispatchEvent(new Event("online")),
    ];
    for (const [i, trigger] of triggers.entries()) {
      trigger();
      await vi.advanceTimersByTimeAsync(1);
      trigger();
      expect(request).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("rechecks every peer signal and only redirects after server confirmation", async () => {
    request
      .mockResolvedValueOnce(valid(null))
      .mockResolvedValueOnce(valid(expiry(hour)))
      .mockResolvedValueOnce(valid(expiry(hour)))
      .mockResolvedValueOnce(unauthorized());
    mount();
    await verifyCurrentSession();
    peer("session_renewed");
    await vi.advanceTimersByTimeAsync(1);
    peer("session_expired");
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(3);
    expect(router.replace).not.toHaveBeenCalled();
    peer("logged_out");
    await vi.advanceTimersByTimeAsync(1);
    expect(router.replace).toHaveBeenCalledOnce();
  });

  it("removes listeners, active checks and timers on public routes and unmount", async () => {
    history.replaceState(null, "", "/privacy");
    const { update, unmount } = mount(expiry(-5000));
    await notifySessionAuthFailure({ path: "/api/v1/auth/me" });
    window.dispatchEvent(new Event("focus"));
    peer("logged_out");
    expect(request).not.toHaveBeenCalled();
    history.replaceState(null, "", "/");
    update(expiry(5000));
    history.replaceState(null, "", "/privacy");
    update(expiry(5000));
    expect(await verifyCurrentSession()).toBe("skipped");
    history.replaceState(null, "", "/");
    update(expiry(5000));
    unmount();
    window.dispatchEvent(new Event("online"));
    peer("logged_out");
    await vi.advanceTimersByTimeAsync(6000);
    expect(request).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });
});
