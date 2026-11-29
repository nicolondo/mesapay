import { beforeEach, expect, it, vi } from "vitest";
import { Children, isValidElement, type ReactNode } from "react";
import Consent from "./page";

const h = vi.hoisted(() => ({
  userId: "admin",
  origin: "https://mesapay.co",
  host: "mesapay.co",
  issue: vi.fn(),
}));
vi.mock("@/auth", () => ({
  auth: async () => ({
    user: { id: h.userId, email: "admin@example.invalid" },
  }),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: h.host, origin: h.origin }),
  cookies: async () => ({ get: () => ({ value: "pt" }) }),
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("@/lib/crm/mcp/oauth", () => ({
  connectorContext: async () => ({ role: "platform_admin" }),
  issueCode: h.issue,
  authorizationRequest: async (params: unknown) => ({
    client: { name: "Test" },
    params,
  }),
}));
const props = {
  searchParams: Promise.resolve({
    redirect_uri: "https://client.invalid/return",
    state: "state",
  }),
};
function action(
  node: ReactNode,
): ((form: FormData) => Promise<void>) | undefined {
  if (
    !isValidElement<{
      action?: (form: FormData) => Promise<void>;
      children?: ReactNode;
    }>(node)
  )
    return;
  if (node.type === "form") return node.props.action;
  return Children.toArray(node.props.children).map(action).find(Boolean);
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("APP_PUBLIC_BASE_URL", "https://mesapay.co");
  h.host = "mesapay.co";
  h.origin = "https://mesapay.co";
  h.userId = "admin";
});
it.each(["cross-origin", "different user"])(
  "rejects consent submission for %s",
  async (scenario) => {
    const decide = action(await Consent(props))!;
    if (scenario === "cross-origin") h.origin = "https://other.invalid";
    else h.userId = "other";
    const data = new FormData();
    data.set("decision", "allow");
    await expect(decide(data)).rejects.toThrow("404");
    expect(h.issue).not.toHaveBeenCalled();
  },
);
it("binds the approving user's stored language to the issued grant", async () => {
  const decide = action(await Consent(props))!;
  const data = new FormData();
  data.set("decision", "allow");
  h.issue.mockResolvedValue("test");
  await expect(decide(data)).rejects.toThrow("NEXT_REDIRECT");
  expect(h.issue).toHaveBeenCalledWith("admin", await props.searchParams, "pt");
});
it("redirects www consent to the configured canonical host", async () => {
  h.host = "www.mesapay.co";
  await expect(Consent(props)).rejects.toMatchObject({
    digest: expect.stringContaining(
      "https://mesapay.co/crm-connector/authorize?",
    ),
  });
});
