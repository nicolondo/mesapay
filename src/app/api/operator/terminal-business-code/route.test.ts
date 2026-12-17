import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/secureApi", () => ({ secureApi: (handler: unknown) => handler }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: "u1", role: "operator" } }) }));
vi.mock("@/lib/db", () => ({ db: { restaurant: { findUnique: vi.fn(), update: vi.fn() } } }));

import { POST } from "./route";

describe("POST /api/operator/terminal-business-code", () => {
  it("ya no escribe: cualquier cuerpo → 403 forbidden", async () => {
    const { db } = await import("@/lib/db");
    const res = await POST(
      new Request("http://localhost/api/operator/terminal-business-code", {
        method: "POST",
        body: JSON.stringify({ businessCode: "BC-secret-key-xyZ9" }),
      }),
    );
    const text = await res.text();
    expect(res.status).toBe(403);
    expect(JSON.parse(text)).toEqual({ error: "forbidden" });
    expect(text).not.toContain("xyZ9");
    expect(db.restaurant.update).not.toHaveBeenCalled();
  });
});