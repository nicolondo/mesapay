import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";
import estudioCompetencia from "./src/content/competencia/estudio.json";

// next-intl: apunta al request config (modo sin routing por URL).
const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

const nextConfig: NextConfig = {
  // El router compara el origen exacto del rewrite con el de next start.
  // Conserva 127.0.0.1 en req.url (NextURL lo normaliza a localhost).
  // Un futuro redirect en middleware debe emitir Location relativo: con este
  // flag, NextResponse.redirect(new URL(path, req.url)) expondría el listener.
  skipProxyUrlNormalize: true,
  // CI comprueba también las pruebas con tsc; Next omite sus diagnósticos en el build.
  typescript: {
    tsconfigPath: process.env.NODE_ENV === "production" ? "tsconfig.build.json" : "tsconfig.json",
  },
  // ssh2/ssh2-sftp-client usan bindings nativos + requires dinámicos que el
  // bundler no puede empaquetar. Se dejan como require() de Node en el server.
  // exceljs: librería grande con requires dinámicos; se deja como require de Node en el server.
  serverExternalPackages: ["ssh2", "ssh2-sftp-client", "sharp", "exceljs"],
  // El checkout y /operator/caja necesitan el Referer con la ruta completa dentro
  // del mismo origen. Si se oculta, volver de un abono abre una ficha en blanco.
  async headers() {
    return [
      { source: "/crm-connector/authorize", headers: [
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        { key: "Referrer-Policy", value: "no-referrer" },
      ] },
      // El PDF del estudio es un archivo estático: la etiqueta `robots` de
      // la página no lo cubre. Mientras el estudio esté en verificación,
      // tampoco debe indexarse por su cuenta.
      ...(estudioCompetencia.verificado
        ? []
        : [{
            source: "/comparativa/:archivo*.pdf",
            headers: [{ key: "X-Robots-Tag", value: "noindex" }],
          }]),
    ];
  },
  // Presentación comercial pública (mesapay.co/presentacion): un HTML
  // estático en public/presentacion/ con sus capturas. Next no sirve
  // index.html de una carpeta por su cuenta, así que la ruta sin archivo se
  // reescribe a él.
  async rewrites() {
    return [{ source: "/presentacion", destination: "/presentacion/index.html" }];
  },
};

export default withNextIntl(nextConfig);
