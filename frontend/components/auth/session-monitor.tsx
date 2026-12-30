"use client";

import { useQueryClient } from "@tanstack/react-query";
import { usePathname, useRouter } from "next/navigation";
import { useEffect } from "react";

import { buildLoginRedirectUrl, isPublicPath } from "@/lib/public-paths";
import {
  registerSessionExpiryMonitor,
  subscribeCrossTabSessionEvents,
  verifyCurrentSession,
} from "@/lib/session-expiry";
import { clearWelcomeSessionState } from "@/lib/welcome-session";

const MAX_TIMER_MS = 3_600_000;

export function SessionMonitor({
  sessionExpiresAt = null,
}: {
  sessionExpiresAt?: string | null;
}) {
  const isPublic = isPublicPath(usePathname());
  const router = useRouter();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (isPublic) return;

    let timer: number | undefined;
    let expiresAt: string | null = null;
    let deadlineMs: number | null = null;
    let retryAttempt = 0;
    let cancelled = false;

    async function checkDeadline() {
      const result = await verifyCurrentSession({ force: true });
      if (!cancelled && result === "indeterminate") {
        const delay = Math.min(15_000 * 2 ** retryAttempt, 60_000);
        retryAttempt += 1;
        timer = window.setTimeout(checkDeadline, delay);
      }
    }

    function schedule(next: string | null) {
      // In particular, don't keep checking an unchanged deadline if the
      // device clock is ahead of the server.
      if (next === expiresAt) return;
      expiresAt = next;
      window.clearTimeout(timer);
      const deadline = Date.parse(next ?? "") + 1_000;
      deadlineMs = Number.isFinite(deadline) ? deadline : null;
      if (deadlineMs === null) return;
      retryAttempt = 0;

      function tick() {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          void checkDeadline();
          return;
        }
        timer = window.setTimeout(tick, Math.min(remaining, MAX_TIMER_MS));
      }
      tick();
    }

    const unregister = registerSessionExpiryMonitor({
      onSessionValid: schedule,
      onExpired() {
        window.clearTimeout(timer);
        clearWelcomeSessionState();
        queryClient.clear();
        const { pathname, search, hash } = window.location;
        router.replace(
          buildLoginRedirectUrl(pathname, search, hash, "session_expired"),
        );
        router.refresh();
      },
    });
    schedule(sessionExpiresAt);

    function checkPassively() {
      const overdue = deadlineMs !== null && Date.now() >= deadlineMs;
      void verifyCurrentSession({ force: overdue });
    }
    function onVisibility() {
      if (document.visibilityState === "visible") checkPassively();
    }
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) checkPassively();
    }

    const unsubscribe = subscribeCrossTabSessionEvents(() => {
      void verifyCurrentSession({ force: true, supersede: true });
    });
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", checkPassively);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("online", checkPassively);
    return () => {
      cancelled = true;
      unregister();
      unsubscribe();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", checkPassively);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("online", checkPassively);
    };
  }, [isPublic, queryClient, router, sessionExpiresAt]);

  return null;
}
