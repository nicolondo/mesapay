"use client";

import { useEffect } from "react";
import { dinerLoginReturn } from "@/lib/dinerMenuReturn";
import { withSignedInQuery } from "@/lib/dinerAuthFlow";

const POLL_MS = 4000;

/**
 * Sondeo suave mientras el comensal espera el correo de acceso: cuando el
 * enlace se canjea en OTRA pestaña de este mismo navegador, la cookie de
 * sesión ya está aquí y esta pestaña vuelve sola a su destino. Si el enlace
 * se abrió en otro navegador (la app del correo), aquí nunca hay sesión: la
 * pantalla lo explica y el sondeo se apaga cuando el enlace caduca.
 */
export function DinerMagicWaitPoller({
  slug,
  returnPath,
  expiresAtMs,
}: {
  slug: string;
  /** Destino ya validado (carta con su mesa o «Mi cuenta»). */
  returnPath: string;
  expiresAtMs: number;
}) {
  useEffect(() => {
    let stopped = false;

    const stop = () => {
      stopped = true;
      clearInterval(timer);
      clearTimeout(expiry);
      document.removeEventListener("visibilitychange", onVisibility);
    };

    const poll = async () => {
      if (stopped) return;
      if (Date.now() > expiresAtMs) {
        stop();
        return;
      }
      try {
        const res = await fetch(`/api/tenant/${slug}/diner/profile`, {
          method: "GET",
          credentials: "same-origin",
        });
        if (stopped || !res.ok) return;
        const j = (await res.json()) as { authenticated?: boolean };
        if (j.authenticated) {
          stop();
          window.location.assign(withSignedInQuery(dinerLoginReturn(slug, returnPath)));
        }
      } catch {
        /* sin sesión aún */
      }
    };

    function onVisibility() {
      if (document.visibilityState === "visible") void poll();
    }

    document.addEventListener("visibilitychange", onVisibility);
    const timer = setInterval(() => void poll(), POLL_MS);
    const expiry = setTimeout(stop, Math.max(0, expiresAtMs - Date.now()));
    void poll();

    return stop;
  }, [slug, returnPath, expiresAtMs]);

  return null;
}
