import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import es from "../../../../messages/es.json";
import en from "../../../../messages/en.json";
import pt from "../../../../messages/pt.json";
import type { ThreadMedia } from "@/lib/whatsapp/panel/thread";
import { MessageMedia, formatDuration, mediaUrl } from "./MessageMedia";

const catalogs = { es, en, pt };
function render(kind: "audio" | "image", media: ThreadMedia, locale: keyof typeof catalogs = "es") {
  const intl = { locale, timeZone: "America/Bogota", messages: catalogs[locale] } as unknown as ComponentProps<typeof NextIntlClientProvider>;
  return renderToStaticMarkup(createElement(NextIntlClientProvider, intl,
    createElement(MessageMedia, { chatId: "chat1", messageId: "msg1", kind, media })));
}
const url = "/api/admin/whatsapp/chats/chat1/messages/msg1/media";

afterEach(() => { vi.unstubAllGlobals(); });

describe("adjuntos en el hilo de WhatsApp", () => {
  it("una nota de voz lista: reproductor nativo sin precarga, etiqueta y duración", () => {
    const html = render("audio", { state: "ready", mime: "audio/ogg", ptt: true, durationSeconds: 65 });
    expect(html).toContain(`<audio controls="" preload="none" src="${url}"`);
    expect(html).toContain("Nota de voz");
    expect(html).toContain("1:05");
    expect(html).toContain('aria-label="Nota de voz, 1:05"');
    const audio = render("audio", { state: "ready", mime: "audio/mpeg", ptt: false, durationSeconds: null });
    expect(audio).toContain(">Audio<");
    expect(audio).not.toContain("Nota de voz");
  });

  it("si el navegador no reproduce Ogg/Opus lo dice y ofrece descargarlo", () => {
    const canPlayType = vi.fn(() => "");
    vi.stubGlobal("document", { createElement: () => ({ canPlayType }) });
    const html = render("audio", { state: "ready", mime: "audio/ogg", ptt: true, durationSeconds: 3 });
    expect(canPlayType).toHaveBeenCalledWith('audio/ogg; codecs="opus"');
    expect(html).not.toContain("<audio");
    expect(html).toContain("Tu navegador no reproduce este formato.");
    expect(html).toContain(`<a href="${url}" download=""`);
  });

  it("una imagen lista es una miniatura que abre la vista ampliada", () => {
    const html = render("image", { state: "ready", mime: "image/jpeg", ptt: false, durationSeconds: null });
    expect(html).toContain('<button type="button" class="wa-media-thumb" aria-label="Ver la imagen en grande">');
    expect(html).toContain(`src="${url}"`);
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('alt="Imagen del chat"');
  });

  it("muestra descargando y cada motivo de no disponible, en los tres idiomas", () => {
    expect(render("audio", { state: "pending" })).toContain('role="status">Descargando el audio…');
    expect(render("image", { state: "pending" })).toContain("Descargando la imagen…");
    expect(render("audio", { state: "unavailable", reason: "legacy" })).toContain("vuelve a vincular WhatsApp para recuperarlo si WhatsApp aún lo conserva".replace("vuelve", "Vuelve"));
    for (const locale of ["es", "en", "pt"] as const) {
      for (const reason of ["expired", "too_large", "unsupported", "download_failed", "unlinked", "legacy"] as const) {
        const html = render("audio", { state: "unavailable", reason }, locale);
        expect(html).toContain(catalogs[locale].adminWhatsapp.media.unavailable[reason].replace(/'/g, "&#x27;"));
        expect(html).not.toContain("<audio");
        expect(html).not.toContain("adminWhatsapp.");
      }
    }
    expect(render("image", { state: "unavailable", reason: "expired" }, "en")).toContain("WhatsApp no longer keeps it");
  });

  it("a pedido: explica el motivo y ofrece «Descargar audio/imagen», en los tres idiomas", () => {
    for (const locale of ["es", "en", "pt"] as const) {
      const m = catalogs[locale].adminWhatsapp.media;
      for (const reason of ["old", "expired", "retry_later"] as const) {
        const audio = render("audio", { state: "on_demand", reason }, locale);
        expect(audio).toContain(m.onDemand[reason].replace(/'/g, "&#x27;"));
        expect(audio).toContain(`>${m.downloadAudio}</button>`);
        expect(audio).not.toContain("<audio");
      }
      expect(render("image", { state: "on_demand", reason: "old" }, locale)).toContain(`>${m.downloadImage}</button>`);
    }
  });

  it("la URL codifica los ids y la duración se formatea en m:ss", () => {
    expect(mediaUrl("a/b", "c?d")).toBe("/api/admin/whatsapp/chats/a%2Fb/messages/c%3Fd/media");
    expect(formatDuration(0)).toBe("0:00");
    expect(formatDuration(9.6)).toBe("0:10");
    expect(formatDuration(3600)).toBe("60:00");
  });
});
