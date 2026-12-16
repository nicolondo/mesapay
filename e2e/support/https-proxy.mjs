/**
 * Proxy TLS local SOLO para pruebas e2e (nunca para producción).
 *
 * `next start` corre con NODE_ENV=production y sus cookies llevan `Secure`,
 * como en mesapay.co. WebKit (Safari) no envía cookies `Secure` por http, ni
 * siquiera a localhost, así que la carta entraba en un bucle de redirecciones.
 * En vez de tocar la app, las pruebas hablan https con este proxy, igual que
 * el celular del comensal con nginx en producción.
 *
 * Uso: node e2e/support/https-proxy.mjs  (E2E_HTTPS_PORT, E2E_UPSTREAM_PORT)
 * El certificado es autofirmado y efímero (openssl, carpeta temporal).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

const port = Number(process.env.E2E_HTTPS_PORT ?? 3453);
const upstreamPort = Number(process.env.E2E_UPSTREAM_PORT ?? 3300);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mesapay-e2e-tls-"));
const keyFile = path.join(dir, "key.pem");
const certFile = path.join(dir, "cert.pem");
execFileSync(
  "openssl",
  ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-keyout", keyFile, "-out", certFile],
  { stdio: "ignore" },
);
const tls = { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
fs.rmSync(dir, { recursive: true, force: true });

const server = https.createServer(tls, (req, res) => {
  const upstream = http.request(
    {
      host: "127.0.0.1",
      port: upstreamPort,
      path: req.url,
      method: req.method,
      // Como nginx: fija la IP y el esquema; el Host se conserva.
      headers: { ...req.headers, "x-real-ip": "127.0.0.1", "x-forwarded-proto": "https" },
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on("error", (err) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end(String(err));
  });
  req.pipe(upstream);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`e2e https proxy https://localhost:${port} -> http://127.0.0.1:${upstreamPort}`);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
