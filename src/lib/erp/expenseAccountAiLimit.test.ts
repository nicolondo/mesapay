// I2: el cupo de «Sugerir con IA» es POR COMERCIO, por minuto y por día.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ rateLimit: vi.fn() }));
vi.mock("@/lib/rateLimit", () => ({ rateLimit: m.rateLimit }));

import { allowExpenseAccountAi } from "./expenseAccountAiLimit";

beforeEach(() => vi.resetAllMocks());

describe("allowExpenseAccountAi", () => {
  it("cuenta por comercio: 15 por minuto y 200 por día", async () => {
    m.rateLimit.mockResolvedValue(true);
    await expect(allowExpenseAccountAi("r1")).resolves.toBe(true);
    expect(m.rateLimit).toHaveBeenCalledWith("expense-account-ai:minute:r1", 15, 60);
    expect(m.rateLimit).toHaveBeenCalledWith("expense-account-ai:day:r1", 200, 86_400);
  });

  it("agotado el minuto, no consulta el día y niega", async () => {
    m.rateLimit.mockResolvedValueOnce(false);
    await expect(allowExpenseAccountAi("r1")).resolves.toBe(false);
    expect(m.rateLimit).toHaveBeenCalledTimes(1);
  });

  it("agotado el día, niega", async () => {
    m.rateLimit.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(allowExpenseAccountAi("r1")).resolves.toBe(false);
  });
});
