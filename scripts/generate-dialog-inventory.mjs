#!/usr/bin/env node
import { execSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const OUT =
  process.argv[2] ??
  "/private/tmp/claude-501/-Users-nicolas-Documents-APPS-MESAPAY/cfb00752-6d82-4c78-aa03-d048f1179049/scratchpad/dialogos/inventario.md";

const SET72 = new Set(
  execSync("git show --name-only --pretty=format: 72cc5327 2>/dev/null || true", { cwd: ROOT })
    .toString()
    .split("\n")
    .filter(Boolean),
);

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory() && e.name !== "node_modules") return walk(p);
    if (e.isFile() && e.name.endsWith(".tsx") && !e.name.includes(".test.")) return [p];
    return [];
  });
}

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

function rowFor(fullRel, text) {
  const hasMarker =
    /role="dialog"|aria-modal|<dialog\b|AppDialog\b|fixed inset-0|SheetContent\b|mp-sheet\b/.test(text);
  if (!hasMarker) return null;

  const hasClose =
    /✕|mp-icon-button|mp-icobtn|closeSheet|closeMenu|soldOutClose|scrollDialogStickyCloseRail|aria-label=\{t\("close|onClick=\{onClose\}[^>]{0,120}shrink-0/.test(
      text,
    ) || /aria-label=\{tr\("close/.test(text);
  const scrollOuter = /max-h-\[[^\]]+\][^"'\n]{0,80}overflow-y-auto/.test(text);
  const scrollInner =
    /min-h-0[\s\S]{0,60}flex-1[\s\S]{0,60}overflow-y-auto|overflow-y-auto\s+flex-1/.test(text);
  const canScroll = scrollOuter || scrollInner;
  const stickyUtil = /scrollDialogStickyHeader/.test(text);
  const flexCol = /flex-col[\s\S]{0,700}shrink-0[\s\S]{0,900}overflow-y-auto/.test(text);
  const stickyManual = /sticky top-0 z-10/.test(text);

  const idx = Math.min(
    ...["role=\"dialog\"", "AppDialog", "fixed inset-0", "SheetContent"]
      .map((s) => text.indexOf(s))
      .filter((i) => i >= 0),
  );
  const line = Number.isFinite(idx) ? lineOf(text, idx) : 1;
  const pantalla = fullRel.split("/").pop().replace(".tsx", "");

  let estado = "no aplica";
  let nota = "";
  let cabeceraFija = "n/a";

  const cierreFueraDeScroll =
    hasClose &&
    /border-b[\s\S]{0,1200}max-h-\[[^\]]+\][^"'\n]{0,40}overflow-y-auto/.test(text);

  if (canScroll && hasClose) {
    if (cierreFueraDeScroll) {
      estado = "ya estaba bien";
      cabeceraFija = "sí";
      nota = "✕ y título fuera del bloque que scrollea.";
    } else if (stickyUtil && SET72.has(fullRel)) {
      estado = "arreglado en 72cc5327";
      cabeceraFija = "sí";
    } else if (stickyUtil || flexCol || stickyManual) {
      estado = SET72.has(fullRel) ? "arreglado en 72cc5327" : "arreglado ahora";
      cabeceraFija = "sí";
      if (stickyManual && !stickyUtil) nota = "sticky manual en componente local.";
    } else {
      estado = "pendiente";
      cabeceraFija = "no";
      nota = "Falta sticky compartido o flex-col.";
    }
  } else if (canScroll && !hasClose) {
    estado = "no aplica";
    nota = "Scroll sin ✕ en cabecera (cancelar en pie o flujo dedicado).";
    cabeceraFija = flexCol || stickyManual ? "sí (sin ✕)" : "n/a";
  }
  if (/TemplatesClient|WhatsappTemplatesClient|CrmCalendario|CrmNewLeadSheet|CrmTeamClient/.test(fullRel) && flexCol) {
    estado = "ya estaba bien";
    nota = "Flex-col: ✕ en cabecera shrink-0 fuera del overflow; cierre siempre visible.";
    cabeceraFija = "sí";
  } else if (!canScroll && hasClose) {
    estado = "no aplica";
    nota = "Confirmación o panel corto sin overflow acotado.";
  } else if (!canScroll && !hasClose) {
    nota = "Overlay/backdrop sin popup desplazable típico.";
  }

  if (
    !canScroll &&
    hasClose &&
    stickyUtil &&
    /InventarioClient|MesasGrid|ActivosTab/.test(fullRel)
  ) {
    estado = SET72.has(fullRel) ? "arreglado en 72cc5327" : "ya estaba bien";
    cabeceraFija = "sí";
    nota = "Sticky preventivo en hoja que puede crecer con zoom/texto largo.";
  }

  return {
    ubicacion: `${fullRel}:${line}`,
    pantalla,
    cierre: hasClose ? "sí" : "no",
    scroll: canScroll ? (scrollOuter ? "contenedor" : "cuerpo") : "no",
    cabeceraFija,
    estado,
    nota,
  };
}

const rows = [];
for (const f of walk(join(ROOT, "src"))) {
  const fullRel = f.replace(ROOT + "/", "").replace(/\\/g, "/");
  let text;
  try {
    text = readFileSync(f, "utf8");
  } catch {
    continue;
  }
  const r = rowFor(fullRel, text);
  if (r) rows.push(r);
}

rows.sort((a, b) => a.ubicacion.localeCompare(b.ubicacion));

const totals = {
  total: rows.length,
  c72: rows.filter((r) => r.estado === "arreglado en 72cc5327").length,
  ahora: rows.filter((r) => r.estado === "arreglado ahora").length,
  noAplica: rows.filter((r) => r.estado === "no aplica").length,
  pendiente: rows.filter((r) => r.estado === "pendiente").length,
  yaBien: rows.filter((r) => r.estado === "ya estaba bien").length,
};

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(
  OUT,
  `# Inventario de diálogos / hojas (MESAPAY)

Generado: ${new Date().toISOString()}

## Totales

| Métrica | Cantidad |
|---------|----------|
| Entradas | ${totals.total} |
| Ya estaba bien | ${totals.yaBien} |
| Arreglado en 72cc5327 | ${totals.c72} |
| Arreglado ahora | ${totals.ahora} |
| No aplica | ${totals.noAplica} |
| Pendiente | ${totals.pendiente} |

## Tabla

| Ubicación | Pantalla | ¿Cierre? | ¿Scroll? | Cabecera fija | Estado | Notas |
|-----------|----------|----------|----------|---------------|--------|-------|
${rows.map((r) => `| \`${r.ubicacion}\` | ${r.pantalla} | ${r.cierre} | ${r.scroll} | ${r.cabeceraFija} | ${r.estado} | ${(r.nota || "").replace(/\|/g, "\\|")} |`).join("\n")}
`,
);
console.log(JSON.stringify(totals));