"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { AppDialog } from "@/components/ui/AppDialog";
import type { ThreadMedia } from "@/lib/whatsapp/panel/thread";

/** Ruta del archivo: misma guardia que el resto del panel y sin caché. */
export function mediaUrl(chatId: string, messageId: string) {
  return `/api/admin/whatsapp/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/media`;
}

export function formatDuration(seconds: number) {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** Las notas de voz llegan en Ogg/Opus: Safari antiguo no las reproduce. */
function playable(mime: string) {
  const audio = document.createElement("audio");
  const type = mime === "audio/ogg" ? 'audio/ogg; codecs="opus"' : mime;
  return audio.canPlayType(type) !== "";
}

/** Nota de voz, audio o imagen dentro de la burbuja, con su estado. */
export function MessageMedia({ chatId, messageId, kind, media }: {
  chatId: string;
  messageId: string;
  kind: "audio" | "image";
  media: ThreadMedia;
}) {
  const t = useTranslations("adminWhatsapp.media");
  if (media.state === "pending") {
    return <p className="wa-media-state" role="status">{t(kind === "audio" ? "downloadingAudio" : "downloadingImage")}</p>;
  }
  if (media.state === "unavailable") {
    return <p className="wa-media-state wa-media-state--off">{t(`unavailable.${media.reason}`)}</p>;
  }
  const url = mediaUrl(chatId, messageId);
  return kind === "audio"
    ? <AudioPlayer url={url} mime={media.mime} ptt={media.ptt} durationSeconds={media.durationSeconds} />
    : <ImagePreview url={url} />;
}

function AudioPlayer({ url, mime, ptt, durationSeconds }: { url: string; mime: string; ptt: boolean; durationSeconds: number | null }) {
  const t = useTranslations("adminWhatsapp.media");
  // El hilo sólo se pinta en el navegador, tras cargar los mensajes.
  const [supported] = useState(() => typeof document === "undefined" || playable(mime));
  const label = ptt ? t("voiceNote") : t("audio");
  const duration = durationSeconds ? formatDuration(durationSeconds) : null;
  return (
    <div className="wa-media-audio">
      <span className="wa-media-caption">
        <span>{label}</span>{duration && <span className="wa-media-duration">{duration}</span>}
      </span>
      {supported
        ? <audio controls preload="none" src={url} aria-label={duration ? t("playLabelDuration", { label, duration }) : label} className="wa-media-player" />
        : (
          <p className="wa-media-state">
            {t("cannotPlay")}{" "}
            <a href={url} download className="wa-link">{t("download")}</a>
          </p>
        )}
    </div>
  );
}

function ImagePreview({ url }: { url: string }) {
  const t = useTranslations("adminWhatsapp");
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="wa-media-thumb" onClick={() => setOpen(true)} aria-label={t("media.openImage")}>
        {/* eslint-disable-next-line @next/next/no-img-element -- archivo privado del panel, sin optimizador */}
        <img src={url} alt={t("media.imageAlt")} loading="lazy" decoding="async" />
      </button>
      {open && (
        <AppDialog label={t("media.imageDialog")} onClose={() => setOpen(false)} className="wa-media-dialog">
          <div className="wa-media-dialog-body">
            {/* eslint-disable-next-line @next/next/no-img-element -- archivo privado del panel, sin optimizador */}
            <img src={url} alt={t("media.imageAlt")} />
            <button type="button" autoFocus className="mp-btn mp-btn--secondary" onClick={() => setOpen(false)}>{t("close")}</button>
          </div>
        </AppDialog>
      )}
    </>
  );
}
