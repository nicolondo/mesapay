import { Children, isValidElement, type ReactElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { CrmConnectors } from "./CrmConnectors";

const h = vi.hoisted(() => ({
  role: "platform_admin",
  origin: "https://mesapay.co",
  enabled: false,
  grant: { clientId: "client", userId: "seller" },
  updateGrants: vi.fn(),
  updateConfig: vi.fn(),
  audit: vi.fn(),
  transaction: vi.fn(),
}));
vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: "actor", role: h.role } }),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: "mesapay.co", origin: h.origin }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next-intl/server", () => ({
  getLocale: async () => "es",
  getTranslations: async () => (key: string) => key,
}));
vi.mock("@/lib/db", () => ({
  db: {
    crmMcpGrant: {
      findMany: async () => [
        {
          id: "grant",
          client: { name: "Client" },
          user: { email: "sales@example.invalid" },
          createdAt: new Date(),
          lastUsedAt: null,
        },
      ],
    },
    platformConfig: {
      findUnique: async () => ({ crmMcpSalesEnabled: h.enabled }),
    },
    $transaction: h.transaction,
  },
}));
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("APP_PUBLIC_BASE_URL", "https://mesapay.co");
  h.role = "platform_admin";
  h.origin = "https://mesapay.co";
  h.enabled = false;
  h.transaction.mockImplementation((run) =>
    run({
      crmMcpGrant: {
        findUnique: async () => h.grant,
        updateMany: h.updateGrants,
      },
      platformConfig: { upsert: async () => ({}), updateMany: h.updateConfig },
      auditEvent: { create: h.audit },
    }),
  );
});

async function renderActions() {
  const section = await CrmConnectors();
  const forms = Children.toArray(section?.props.children).filter(
    (
      child,
    ): child is ReactElement<{ action: (data: FormData) => Promise<void> }> =>
      isValidElement(child) && child.type === "form",
  );
  expect(forms).toHaveLength(2);
  const data = new FormData();
  data.set("grant", "grant");
  data.set("confirmation", "yes");
  return {
    changeSalesAccess: forms[0].props.action,
    revoke: forms[1].props.action,
    data,
  };
}
it.each(["revoke", "changeSalesAccess"] as const)(
  "%s rechecks the admin role at submission",
  async (name) => {
    const actions = await renderActions();
    h.role = "comercial";
    await actions[name](actions.data);
    expect(h.transaction).not.toHaveBeenCalled();
  },
);
it.each(["revoke", "changeSalesAccess"] as const)(
  "%s rejects a foreign origin before writing",
  async (name) => {
    const actions = await renderActions();
    h.origin = "https://other.invalid";
    await expect(actions[name](actions.data)).rejects.toThrow("404");
    expect(h.transaction).not.toHaveBeenCalled();
  },
);
it("revokes grants for the selected user and client and records the admin", async () => {
  const { revoke, data } = await renderActions();
  h.updateGrants.mockResolvedValue({ count: 2 });
  await revoke(data);
  expect(h.updateGrants).toHaveBeenCalledWith({
    where: { ...h.grant, revokedAt: null },
    data: { revokedAt: expect.any(Date) },
  });
  expect(h.audit).toHaveBeenCalledWith({
    data: expect.objectContaining({
      actorUserId: "actor",
      kind: "crm.mcp.revoke",
      targetId: "seller",
      diff: { clientId: "client", count: 2 },
    }),
  });
});
it("only applies and audits one of two confirmed changes from the same flag state", async () => {
  const { changeSalesAccess, data } = await renderActions();
  h.updateConfig.mockImplementation(({ where, data }) => {
    if (h.enabled !== where.crmMcpSalesEnabled) return { count: 0 };
    h.enabled = data.crmMcpSalesEnabled;
    return { count: 1 };
  });
  await changeSalesAccess(new FormData());
  expect(h.transaction).not.toHaveBeenCalled();
  await Promise.all([changeSalesAccess(data), changeSalesAccess(data)]);
  expect(h.enabled).toBe(true);
  expect(h.updateConfig).toHaveBeenCalledTimes(2);
  expect(h.audit).toHaveBeenCalledTimes(1);
  expect(h.audit).toHaveBeenCalledWith({
    data: expect.objectContaining({
      kind: "crm.mcp.sales_access",
      diff: {
        before: { crmMcpSalesEnabled: false },
        after: { crmMcpSalesEnabled: true },
      },
    }),
  });
});
