import { expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

it("loads the actual knowledge from another working directory with tsx", () => {
  const url = pathToFileURL(resolve("src/lib/whatsapp/agent/prompt.ts")).href;
  const child = spawnSync(process.execPath, ["--import", pathToFileURL(require.resolve("tsx")).href,
    "-e", "import(" + JSON.stringify(url) + ").then(m => { if (!(m.default ?? m).product.length) process.exitCode = 2; })"], {
    cwd: tmpdir(), encoding: "utf8", env: { ...process.env, TSX_TSCONFIG_PATH: resolve("tsconfig.json") },
  });
  expect(child.status, child.stderr).toBe(0);
});

it("fails at worker import, naming only the missing knowledge file", async () => {
  vi.resetModules();
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const name = "guion-soporte.v2.md";
  vi.doMock("node:fs", async importOriginal => {
    const fs = await importOriginal<typeof import("node:fs")>();
    return { ...fs, readFileSync: (file: string | URL, encoding: "utf8") => {
      if (String(file).endsWith(name)) throw new Error("private detail");
      return fs.readFileSync(file, encoding);
    } };
  });
  try {
    await expect(import("../../../worker/whatsapp/worker")).rejects.toThrow("WA_KNOWLEDGE_MISSING");
    expect(log.mock.calls).toEqual([["wa:knowledge_missing", name]]);
  } finally {
    vi.doUnmock("node:fs");
    log.mockRestore();
    vi.resetModules();
  }
});

it("loads the evaluation prefix and client without initializing the inherited Prisma connection", () => {
  const child = spawnSync(process.execPath, ["--import", "tsx", "-e", [
    'Promise.all(["prompt", "tools", "client"].map(name => import("./src/lib/whatsapp/agent/" + name + ".ts")))',
    '.then(() => { if (globalThis.prisma) process.exitCode = 2; });',
  ].join("")], { encoding: "utf8", env: { ...process.env, NODE_ENV: "test",
    DATABASE_URL: "postgresql://localhost:1/mesapay_inherited_test" } });
  expect(child.status, child.stderr).toBe(0);
});
