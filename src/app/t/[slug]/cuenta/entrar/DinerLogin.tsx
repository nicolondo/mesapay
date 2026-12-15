"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { BackToMenu } from "../BackToMenu";
import {
  dinerAuthDestination,
  dinerAuthHref,
  dinerMenuReturn,
} from "@/lib/dinerMenuReturn";
import { withSignedInQuery } from "@/lib/dinerAuthFlow";
import { DinerMagicWaitPoller } from "../DinerMagicWaitPoller";
import { useTranslations } from "next-intl";

/**
 * Formulario de ingreso del comensal en UN comercio.
 *
 * Todo el fetch va contra `/api/tenant/<slug>/diner/*`: el restaurante
 * viaja en la ruta, nunca en el cuerpo. Si lo mandara el cliente, cualquiera
 * podría pedir un enlace de acceso "por" otro local.
 */
type LoginProps = { slug: string; restaurantName: string; ttlMinutes: number };

export function DinerLogin(props: LoginProps) {
  return (
    <Suspense fallback={null}>
      <Inner {...props} />
    </Suspense>
  );
}

type Mode = "password" | "magic" | "magic_sent" | "not_found";

function Inner({ slug, restaurantName, ttlMinutes }: LoginProps) {
  const t = useTranslations("customerAuth");
  const search = useSearchParams();
  const rawFrom = search.get("from");
  const rawCallback = search.get("callbackUrl");
  const menu = dinerMenuReturn(slug, rawFrom);
  // Desde la carta vuelve a la carta (con su mesa); desde «Mi cuenta», a
  // «Mi cuenta». Ambos validados: nunca sale del comercio.
  const returnTo = dinerAuthDestination(slug, { from: rawFrom, callbackUrl: rawCallback });
  const [magicExpiresAtMs] = useState(() => Date.now() + ttlMinutes * 60_000);

  const [mode, setMode] = useState<Mode>("password");
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [sentTo, setSentTo] = useState("");
  const [retry, setRetry] = useState(false);
  const feedback = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (err || mode === "magic_sent" || mode === "not_found") feedback.current?.focus();
    else if (mode === "magic" && !busy) input.current?.focus();
  }, [mode, err, busy]);

  // Los endpoints devuelven CÓDIGOS de error, no texto: la app es
  // trilingüe y el copy sale del catálogo, no del servidor.
  function messageFor(code: string | undefined): string {
    switch (code) {
      case "invalid_identifier":
        return t("magicInvalid");
      case "account_conflict":
        return t("magicConflict");
      case "account_disabled":
        return t("magicDisabled");
      case "email_failed":
        return t("magicFailed");
      case "invalid_credentials":
        return t("errInvalidCredentials");
      case "invalid":
        return t("errInvalid");
      default:
        return t("errGeneric");
    }
  }

  async function onSubmitPassword(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch(`/api/tenant/${slug}/diner/login`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ identifier, password }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        setErr(messageFor(j.error));
        return;
      }
      window.location.assign(withSignedInQuery(returnTo));
    } catch {
      setErr(t("errGeneric"));
    } finally {
      setBusy(false);
    }
  }

  async function onSubmitMagic(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      setRetry(false);
      const res = await fetch(`/api/tenant/${slug}/diner/magic-link`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          identifier,
          returnTo: rawFrom ?? undefined,
          callbackUrl: rawCallback ?? undefined,
        }),
      });
      const data = await res.json();
      if (res.ok && data.ok && data.sentTo) {
        setSentTo(data.sentTo);
        setMode("magic_sent");
      } else if (data.error === "not_found") {
        setMode("not_found");
      } else if (data.error === "rate_limited") {
        const seconds = Number(res.headers.get("Retry-After")) || 60;
        setErr(t("magicLimited", { minutes: Math.ceil(seconds / 60) }));
      } else {
        setRetry(data.error === "email_failed");
        setErr(messageFor(data.error));
      }
    } catch {
      setErr(t("errGeneric"));
    } finally {
      setBusy(false);
    }
  }

  const identifierField = (
    <>
      <label
        htmlFor="identifier"
        className="block font-mono text-[10px] tracking-[0.14em] uppercase text-muted mb-1"
      >
        {t("fieldIdentifier")}
      </label>
      <input
        ref={input}
        disabled={busy}
        id="identifier"
        type="text"
        required
        autoComplete="username"
        autoCapitalize="none"
        value={identifier}
        onChange={(e) => setIdentifier(e.target.value)}
        className="w-full h-11 px-3 rounded-lg border border-hairline bg-ivory text-ink mb-4 focus:outline-none focus:border-terracotta"
      />
    </>
  );

  return (
    <main className="flex flex-1 items-center justify-center px-6 py-8 bg-bone">
      <div className="w-full max-w-sm bg-paper rounded-2xl p-7 border border-hairline">
        <BackToMenu href={menu} />
        <div className="font-mono text-[10px] tracking-[0.18em] uppercase text-muted mb-2">
          {restaurantName}
        </div>

        {mode === "magic_sent" ? (
          <>
            <DinerMagicWaitPoller
              slug={slug}
              returnPath={returnTo}
              expiresAtMs={magicExpiresAtMs}
            />
            <div ref={feedback} role="status" tabIndex={-1} className="outline-none">
              <h1 className="font-display text-3xl tracking-[-0.015em] mb-2">
                {t("magicSentTitle")}
              </h1>
              <p className="text-sm text-muted mb-3 break-words">
                {t("magicSentBody", { email: sentTo, minutes: ttlMinutes })}
              </p>
              <p className="text-sm text-muted mb-6">{t("magicSentSameBrowser")}</p>
            </div>
            <button
              type="button"
              onClick={() => setMode("password")}
              className="w-full h-11 rounded-lg border border-hairline text-ink font-medium"
            >
              {t("passwordToggle")}
            </button>
          </>
        ) : mode === "not_found" ? (
          <>
            <h1 className="font-display text-3xl tracking-[-0.015em] mb-2">{t("magicTitle")}</h1>
            <div ref={feedback} role="alert" tabIndex={-1} className="text-sm mb-6 outline-none">
              {t("magicMissing", { restaurant: restaurantName })}
            </div>
            <Link
              href={dinerAuthHref(slug, "registro", menu, rawCallback)}
              onClick={() => {
                // Evita poner correo o documento en la URL y en los logs.
                try { sessionStorage.setItem(`signup:${slug}`, identifier); } catch { /* opcional */ }
              }}
              className="flex items-center justify-center w-full h-11 rounded-lg bg-ink text-bone font-medium"
            >
              {t("magicCreate")}
            </Link>
            <button
              type="button"
              onClick={() => { setIdentifier(""); setMode("magic"); }}
              className="w-full mt-3 h-11 rounded-lg border border-hairline text-ink font-medium"
            >
              {t("magicAnother")}
            </button>
          </>
        ) : mode === "magic" ? (
          <form onSubmit={onSubmitMagic}>
            <h1 className="font-display text-3xl tracking-[-0.015em] mb-2">
              {t("magicTitle")}
            </h1>
            <p className="text-sm text-muted mb-6">{t("magicSubtitle")}</p>
            {identifierField}
            {err && <div ref={feedback} role="alert" tabIndex={-1} className="text-danger text-sm mb-4 outline-none">{err}</div>}
            <button
              type="submit"
              disabled={busy}
              className="w-full h-11 rounded-lg bg-ink text-bone font-medium disabled:opacity-60"
            >
              {busy ? t("magicSubmitting") : retry ? t("magicRetry") : t("magicSubmit")}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setMode("password");
                setErr(null);
              }}
              className="w-full mt-3 text-sm text-terracotta underline"
            >
              {t("passwordToggle")}
            </button>
          </form>
        ) : (
          <form onSubmit={onSubmitPassword}>
            <h1 className="font-display text-3xl tracking-[-0.015em] mb-2">
              {t("loginTitle")}
            </h1>
            <p className="text-sm text-muted mb-6">{t("loginSubtitle")}</p>
            {identifierField}

            <label
              htmlFor="password"
              className="block font-mono text-[10px] tracking-[0.14em] uppercase text-muted mb-1"
            >
              {t("fieldPassword")}
            </label>
            <input
              id="password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full h-11 px-3 rounded-lg border border-hairline bg-ivory text-ink mb-5 focus:outline-none focus:border-terracotta"
            />

            {err && <div className="text-danger text-sm mb-4">{err}</div>}

            <button
              type="submit"
              disabled={busy}
              className="w-full h-11 rounded-lg bg-ink text-bone font-medium disabled:opacity-60"
            >
              {busy ? t("loginSubmitting") : t("loginSubmit")}
            </button>
            <p className="text-xs text-muted-2 mt-3 text-center">
              {t("sessionNote")}
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setMode("magic");
                setErr(null);
              }}
              className="w-full mt-3 text-sm text-terracotta underline"
            >
              {t("magicToggle")}
            </button>
          </form>
        )}

        <div className="mt-5 text-sm text-muted text-center">
          {mode !== "not_found" && mode !== "magic_sent" && <div>
            {t("noAccount")}{" "}
            <Link
              href={dinerAuthHref(slug, "registro", menu, rawCallback)}
              className="text-terracotta underline"
            >
              {t("goSignup")}
            </Link>
          </div>}
          <p className="text-xs text-muted-2 mt-3 leading-snug">
            {t("scopeNote", { restaurant: restaurantName })}
          </p>
        </div>
      </div>
    </main>
  );
}
