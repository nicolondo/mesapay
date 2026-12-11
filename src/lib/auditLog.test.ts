import { expect, it, vi } from "vitest";
import es from "../../messages/es.json";
import { labelForKind } from "./auditLog";

vi.mock("./db", () => ({ db: {} }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));

it("gives a held membership suspension its platform audit label", () => {
  expect(labelForKind("membership.suspend_held")).toBe(es.opAdmin.audit_membership_suspend_held);
});
