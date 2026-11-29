import { expect, it, vi } from "vitest";
import { getCrmContext } from "./access";

const findUnique = vi.hoisted(() => vi.fn());
vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: "admin", role: "platform_admin" } }),
}));
vi.mock("@/lib/db", () => ({ db: { user: { findUnique } } }));

it("denies a disabled administrator who still has a web session", async () => {
  findUnique.mockResolvedValue({
    id: "admin",
    role: "platform_admin",
    countryCode: null,
    disabledAt: new Date(),
  });
  expect(await getCrmContext()).toBeNull();
  expect(findUnique).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: "admin" },
      select: expect.objectContaining({ disabledAt: true }),
    }),
  );
});
