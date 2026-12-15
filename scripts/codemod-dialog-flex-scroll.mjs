/**
 * Diálogos con cabecera `scrollDialogStickyHeader*` + `overflow-y-auto` en el mismo
 * nodo: pasan a `flex flex-col overflow-hidden` y cuerpo `flex-1 overflow-y-auto`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";

const ROOT = new URL("..", import.meta.url).pathname;
const files = execSync("rg -l scrollDialogStickyHeader --glob '*.tsx' src", {
  cwd: ROOT,
  encoding: "utf8",
})
  .trim()
  .split("\n")
  .filter(Boolean);

const BODY =
  'className="flex-1 min-h-0 overflow-y-auto px-5 pb-5 md:pb-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))]"';
const BODY_SIMPLE = 'className="flex-1 min-h-0 overflow-y-auto px-5 pb-5"';

function padFromDialog(cls) {
  if (/safe-area-inset-bottom/.test(cls)) {
    return 'className="flex-1 min-h-0 overflow-y-auto px-5 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] md:pb-5"';
  }
  if (/\bpx-4\b/.test(cls)) return 'className="flex-1 min-h-0 overflow-y-auto px-4 pb-4"';
  if (/\bsm:px-6\b/.test(cls)) return 'className="flex-1 min-h-0 overflow-y-auto px-5 pb-5 sm:px-6"';
  return BODY_SIMPLE;
}

for (const rel of files) {
  let src = readFileSync(`${ROOT}/${rel}`, "utf8");
  if (!/scrollDialogStickyHeader/.test(src)) continue;
  if (!/role="dialog"|role=\{"dialog"\}/.test(src)) continue;
  if (/flex-1 min-h-0 overflow-y-auto/.test(src)) continue;

  const dialogRe =
    /(<(?:div|dialog)[^>]*role=(?:"dialog"|\{"dialog"\})[^>]*className=\{?`([^`$]+)`\}?[^>]*>)/gs;
  let changed = false;
  src = src.replace(dialogRe, (block, openTag, classes) => {
    if (!/overflow-y-auto/.test(classes) && !/overflow-y-auto/.test(openTag)) return block;
    if (!/scrollDialogStickyHeader/.test(src)) return block;
    let next = classes
      .replace(/\boverflow-y-auto\b/g, "")
      .replace(/\boverflow-x-hidden\b/g, "")
      .replace(/\bpx-5\s+pb-5\s+pt-0\b/g, "")
      .replace(/\bpx-5\s+pb-\[[^\]]+\]\s+md:pb-5\s+pt-0\b/g, "")
      .replace(/\bpx-5\s+pb-5\s+pt-0\s+sm:px-6\b/g, "")
      .replace(/\bpx-4\s+pb-4\s+pt-0\b/g, "")
      .replace(/\bpt-0\b/g, "")
      .replace(/\bpb-5\b/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    if (!/\bflex\b/.test(next)) next = `flex flex-col overflow-hidden ${next}`;
    else if (!/\boverflow-hidden\b/.test(next)) next = `overflow-hidden ${next}`;
    changed = true;
    return openTag.replace(classes, next);
  });

  if (!changed) continue;

  // Insert body wrapper after first scrollDialogStickyHeader block closing tag.
  const headerRe =
    /(<div className=\{scrollDialogStickyHeader[^}]+\}[^>]*>[\s\S]*?<\/div>)(\s*\n)/;
  if (!headerRe.test(src)) continue;

  const dialogMatch = src.match(
    /role=(?:"dialog"|\{"dialog"\})[^>]*className=\{?`([^`$]+)`\}?/,
  );
  const bodyOpen = padFromDialog(dialogMatch?.[1] ?? "");
  src = src.replace(headerRe, `$1$2        <div ${bodyOpen}>\n$2`);
  // Close wrapper before dialog's last closing div - heuristic: one extra </div> before backdrop closes
  const closeRe = /(\n\s*)<\/div>\s*\n(\s*)<\/div>\s*\n(\s*)\);/;
  if (closeRe.test(src)) {
    src = src.replace(closeRe, "$1</div>\n$2</div>\n$3</div>\n$3);");
  } else {
    continue;
  }

  writeFileSync(`${ROOT}/${rel}`, src);
  console.log("updated", rel);
}