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

function ensureImports(src) {
  if (/scrollDialogBodyScroll/.test(src)) return src;
  return src.replace(
    /import \{([^}]+)\} from "@\/components\/ui\/scrollDialogStickyHeader";/,
    (_, inner) => {
      const names = inner
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!names.includes("scrollDialogBodyScroll")) names.unshift("scrollDialogBodyScroll");
      if (!names.includes("scrollDialogScrollPadOp")) names.unshift("scrollDialogScrollPadOp");
      return `import {\n  ${[...new Set(names)].join(",\n  ")},\n} from "@/components/ui/scrollDialogStickyHeader";`;
    },
  );
}

function padExpr(className) {
  if (/safe-area-inset-bottom/.test(className) && /sm:px-6/.test(className))
    return "`${scrollDialogBodyScroll} ${scrollDialogScrollPadOpSm6Safe}`";
  if (/safe-area-inset-bottom/.test(className) && /sm:px-6/.test(className) === false)
    return "`${scrollDialogBodyScroll} ${scrollDialogScrollPadOpSafe}`";
  if (/sm:px-6/.test(className)) return "`${scrollDialogBodyScroll} ${scrollDialogScrollPadOpSm6}`";
  if (/\bpx-4\b/.test(className)) return "`${scrollDialogBodyScroll} ${scrollDialogScrollPadOpP4}`";
  return "`${scrollDialogBodyScroll} ${scrollDialogScrollPadOp}`";
}

function flattenDialogClass(cls) {
  return cls
    .replace(/\boverflow-y-auto\b/g, "")
    .replace(/\boverflow-x-hidden\b/g, "")
    .replace(/\bpx-5\b/g, "")
    .replace(/\bpx-4\b/g, "")
    .replace(/\bpt-0\b/g, "")
    .replace(/\bpb-5\b/g, "")
    .replace(/\bpb-0\b/g, "")
    .replace(/\bsm:px-6\b/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/^/, (s) => (/\bflex\b/.test(s) ? s : `flex flex-col overflow-hidden ${s}`))
    .replace(/\bflex\b[^"]*(?!overflow-hidden)/, (m) =>
      /\boverflow-hidden\b/.test(m) ? m : `${m} overflow-hidden`,
    );
}

for (const rel of files) {
  let src = readFileSync(`${ROOT}/${rel}`, "utf8");
  if (/scrollDialogBodyScroll/.test(src)) continue;
  if (!/role="dialog"/.test(src) || !/overflow-y-auto/.test(src)) continue;

  const roleIdx = src.indexOf('role="dialog"');
  const pre = src.slice(Math.max(0, roleIdx - 500), roleIdx);
  if (!/overflow-y-auto/.test(pre)) continue;

  src = ensureImports(src);

  let pad = "`${scrollDialogBodyScroll} ${scrollDialogScrollPadOp}`";
  src = src.replace(
    /className="([^"]*\bmax-h-\[[^\]]+\][^"]*\boverflow-y-auto[^"]*)"/,
    (m, cls) => {
      pad = padExpr(cls);
      return `className="${flattenDialogClass(cls)}"`;
    },
  );

  const headerRe = /<div className=\{scrollDialogStickyHeader[^}]+\}>[\s\S]*?<\/div>\s*\n/;
  const headerMatch = src.match(headerRe);
  if (!headerMatch) {
    console.warn("skip no header", rel);
    continue;
  }
  const insertAt = headerMatch.index + headerMatch[0].length;
  src =
    src.slice(0, insertAt) +
    `        <div className={${pad}}>\n` +
    src.slice(insertAt);

  const dialogTag = src.lastIndexOf("<div", roleIdx);
  const afterOpen = src.indexOf(">", dialogTag) + 1;
  let depth = 1;
  let i = afterOpen;
  let dialogClose = -1;
  while (i < src.length) {
    const nextOpen = src.indexOf("<div", i);
    const nextClose = src.indexOf("</div>", i);
    if (nextClose === -1) break;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++;
      i = nextOpen + 4;
      continue;
    }
    depth--;
    if (depth === 0) {
      dialogClose = nextClose;
      break;
    }
    i = nextClose + 6;
  }
  if (dialogClose === -1) {
    console.warn("skip no close", rel);
    continue;
  }
  src = `${src.slice(0, dialogClose)}        </div>\n${src.slice(dialogClose)}`;

  writeFileSync(`${ROOT}/${rel}`, src);
  console.log("ok", rel);
}