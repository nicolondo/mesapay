import { Prisma } from "@prisma/client";
import { expect, it, vi } from "vitest";
import { isRetryableConflict, withConflictRetry } from "./retry";

const known = (code: string, state?: string) => new Prisma.PrismaClientKnownRequestError("query", {
  code, clientVersion: "test", meta: { code: state },
});
const unknown = (text: string) => new Prisma.PrismaClientUnknownRequestError(text, { clientVersion: "test" });

it.each([known("P2034"), known("P2010", "40P01"), known("P2010", "40001"),
  unknown('PostgresError { code: "40P01" }'), unknown("deadlock detected"), unknown("could not serialize access"),
  Object.assign(Error("postgres"), { code: "40001" })])("recognizes rolled-back PostgreSQL transactions %#", error => {
  expect(isRetryableConflict(error)).toBe(true);
});

it("retries a whole operation at most three times, returning only its committed result", async () => {
  const error = known("P2034");
  const task = vi.fn().mockRejectedValueOnce(error).mockRejectedValueOnce(known("P2010", "40P01")).mockResolvedValue(7);
  expect(await withConflictRetry(task)).toBe(7);
  expect(task).toHaveBeenCalledTimes(3);
  const persistent = vi.fn().mockRejectedValue(error);
  await expect(withConflictRetry(persistent)).rejects.toBe(error);
  expect(persistent).toHaveBeenCalledTimes(3);
});

it.each([known("P2028"), known("P2002"), known("P2010", "23505"), known("P2010", "55P03"), unknown("invalid field 40001"),
  new Error("deadlock detected"), new Error("WA_LEASE_LOST"), new Error("WA_DISCONNECT_PENDING")])(
  "does not retry a domain failure, constraint or ambiguous timeout %#", async error => {
    const task = vi.fn().mockRejectedValue(error);
    await expect(withConflictRetry(task)).rejects.toBe(error);
    expect(task).toHaveBeenCalledOnce();
  });
