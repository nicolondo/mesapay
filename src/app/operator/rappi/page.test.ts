import { expect, it, vi } from "vitest";
import { RappiError } from "@/lib/rappi/contract";
import { operator } from "@/lib/rappi/api";
import Page from "./page";
import Layout from "./layout";

vi.mock("@/lib/rappi/api", () => ({ operator: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { restaurant: { findUniqueOrThrow: vi.fn() } } }));
vi.mock("./Inbox", () => ({ Inbox: vi.fn() }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); } }));

it("la página y el layout resuelven el módulo apagado como 404 de Next", async () => {
  vi.mocked(operator).mockRejectedValue(new RappiError("not_found",404));
  await expect(Layout({children:null})).rejects.toThrow("NEXT_NOT_FOUND");
  await expect(Page()).rejects.toThrow("NEXT_NOT_FOUND");
});

it("los fallos internos no se convierten en páginas ausentes", async () => {
  const error = new Error("read_failed");
  vi.mocked(operator).mockRejectedValue(error);
  await expect(Page()).rejects.toBe(error);
  await expect(Layout({children:null})).rejects.toBe(error);
});
