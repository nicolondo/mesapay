import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

function verifyGraph(app: boolean) {
  const root = process.cwd();
  const config = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const forbidden = app ? ["baileys", "baileys-core"] : ["server-only", "@/auth", "next", "next-intl/server"];
  const seen = new Set<string>();
  const failures: string[] = [];

  function visit(file: string, chain: string[]) {
    if (seen.has(file)) return;
    seen.add(file);
    const source = ts.createSourceFile(file, ts.sys.readFile(file)!, ts.ScriptTarget.Latest);
    function follow(specifier: string) {
      const trail = [...chain, specifier];
      if (!app && specifier === "baileys" && !file.endsWith("/lib/whatsapp/baileysTransport.ts")) failures.push(trail.join(" -> "));
      if (forbidden.some(name => specifier === name || specifier === name + ".js" || specifier.startsWith(name + "/"))) {
        failures.push(trail.join(" -> "));
        return;
      }
      if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return;
      const resolved = ts.resolveModuleName(specifier, file, options, ts.sys).resolvedModule;
      if (!resolved && /\.(css|svg|png|woff2?)$/.test(specifier)) return;
      if (!resolved || (!app && /^src\/auth(?:\.|\/)/.test(path.relative(root, resolved.resolvedFileName)))) {
        failures.push(trail.join(" -> "));
      } else if (!resolved.isExternalLibraryImport) {
        visit(resolved.resolvedFileName, trail);
      }
    }
    function walk(node: ts.Node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        follow(node.moduleSpecifier.text);
      }
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
          ts.isStringLiteralLike(node.moduleReference.expression)) follow(node.moduleReference.expression.text);
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        const [arg] = node.arguments;
        if (arg && ts.isStringLiteralLike(arg)) follow(arg.text);
        // Los dos catálogos de idioma son JSON locales, sin imports propios.
        else if (!(app && arg && ts.isTemplateExpression(arg) && /^(\.\.\/)+messages\/(crm-mcp\/)?$/.test(arg.head.text) &&
          arg.templateSpans.length === 1 && arg.templateSpans[0].literal.text === ".json")) {
          failures.push([...chain, "dynamic import"].join(" -> "));
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(source);
  }

  const files = (app ? ["src/app"] : ["src/lib/whatsapp", "src/worker"]).flatMap(dir =>
    ts.sys.readDirectory(path.join(root, dir), [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]));
  for (const file of files) visit(file, [path.relative(root, file)]);
  expect(seen.size).toBeGreaterThan(0);
  expect(failures).toEqual([]);
}

it("keeps the WhatsApp and worker graph importable by standalone Node", () => verifyGraph(false));
it("keeps Baileys out of the entire Next application graph", () => verifyGraph(true), 30_000);

function directFollowUpWrites(file: string, code: string) {
  // También la configuración de venta proactiva (un solo escritor).
  const fields = /\b(?:followUp(?:Days|NeedsApproval)|sales(?:FollowUpEnabled|Opening|HalfOpen|FollowUpDays|Close|CloseDay|Windows|DailyCap|SpacingMinMinutes|SpacingMaxMinutes))\b/;
  const errors: string[] = [];
  if (!fields.test(code) || !code.includes("waAgentSettings")) return errors;
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
  const initializers = new Map<string, ts.Expression>();
  function walk(node: ts.Node) {
    if (file === "src/lib/whatsapp/agent/followUpPolicy.ts" && ts.isFunctionDeclaration(node) &&
        node.name?.text === "updateFollowUpSettings") return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      initializers.set(node.name.text, node.initializer);
    if (ts.isCallExpression(node) && /\bwaAgentSettings\.(?:update|updateMany|upsert|create|createMany)$/
      .test(node.expression.getText(source).replace(/\s/g, ""))) {
      // Incluye objetos literales y data/update/create en una variable local.
      let found = fields.test(node.getText(source));
      function check(part: ts.Node) {
        if (ts.isIdentifier(part) && fields.test(initializers.get(part.text)?.getText(source) ?? "")) found = true;
        ts.forEachChild(part, check);
      }
      node.arguments.forEach(check);
      if (found) errors.push(file + ":" + (source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1));
    }
    ts.forEachChild(node, walk);
  }
  walk(source);
  return errors;
}

it("routes all writes of the followup settings through updateFollowUpSettings", () => {
  const panel = "src/lib/whatsapp/panel/settings.ts";
  expect(directFollowUpWrites(panel, "tx.waAgentSettings.update({data: {followUpDays: []}})")).toHaveLength(1);
  expect(directFollowUpWrites(panel, "const data = {followUpNeedsApproval}; db.waAgentSettings.upsert({update: data})"))
    .toHaveLength(1);
  expect(directFollowUpWrites(panel, "tx.waAgentSettings.update({data: {salesWindows: {}}})")).toHaveLength(1);
  const files = ["src", "evals", "integration", "scripts", "prisma"].flatMap(dir =>
    ts.sys.readDirectory(dir, [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]));
  expect(files).toContain(panel);
  expect(files.flatMap(file => directFollowUpWrites(file, ts.sys.readFile(file)!))).toEqual([]);
}, 30_000);
