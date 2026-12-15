"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { dinerPostAuthReturn } from "@/lib/dinerMenuReturn";
import { withSignedInQuery } from "@/lib/dinerAuthFlow";

/** Sondeo suave mientras el comensal espera el correo de acceso. */
export function DinerMagicWaitPoller({
  slug,
  returnPath,
  expiresAtMs,
}: {
  slug: string;
  returnPath: string;
  expiresAtMs: number;
}) {
  const router = useRouter();

  useEffect(() => {
    let stopped = false;

    const poll = async () => {
      if (stopped || Date.now() > expiresAtMs) return;
      try {
        const res = await fetch(`/api/tenant/${slug}/diner/profile`, {
          method: "GET",
          credentials: "same-origin",
        });
        if (stopped || !res.ok) return;
        const j = (await res.json()) as { authenticated?: boolean };
        if (j.authenticated) {
          stopped = true;
          window.location.assign(
            withSignedInQuery(dinerPostAuthReturn(slug, returnPath)),
          );
        }
      } catch {
        /* sin sesión aún */
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") void poll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    const timer = setInterval(() => void poll(), 4000);
    void poll();

    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [slug, returnPath, expiresAtMs, router]);

  return null;
}