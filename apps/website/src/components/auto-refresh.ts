import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

/** Reloads the current route's data every `intervalMs` while `enabled`, e.g. during a run. */
export function useAutoRefresh(enabled: boolean, intervalMs = 5000) {
  const router = useRouter();
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => void router.invalidate(), intervalMs);
    return () => clearInterval(timer);
  }, [enabled, intervalMs, router]);
}
