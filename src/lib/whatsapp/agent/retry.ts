import Anthropic from "@anthropic-ai/sdk";
import { setTimeout as wait } from "node:timers/promises";

function spendLimitReached(body: unknown) {
  const detail = body as { error?: { details?: { error_code?: string } } };
  return detail?.error?.details?.error_code === "enforced_spend_limit_reached";
}

export function permanentApiError(error: unknown) {
  if (!(error instanceof Anthropic.APIError) || error.status == null || error.status < 400 || error.status >= 500) return false;
  if (error.headers?.get("x-should-retry") === "false") return true;
  if (error instanceof Anthropic.RateLimitError) return spendLimitReached(error.error);
  return ![408, 409, 429].includes(error.status);
}

export async function retry<T>(send: () => Promise<T>, signal?: AbortSignal,
  delay: (ms: number) => Promise<void> = ms => wait(ms, undefined, { signal })) {
  for (let attempt = 0; ; attempt++) {
    try { return await send(); }
    catch (error) {
      if (signal?.aborted || attempt >= 2) throw error;
      if (error instanceof Anthropic.APIError && error.headers?.get("x-should-retry") === "false") throw error;
      let ms = 500 * 2 ** attempt;
      if (error instanceof Anthropic.RateLimitError) {
        if (spendLimitReached(error.error)) throw error;
        const seconds = Number(error.headers?.get("retry-after"));
        if (seconds > 10) throw error;
        if (seconds > 0) ms = Math.max(ms, seconds * 1000);
      } else if (error instanceof Anthropic.InternalServerError || error instanceof Anthropic.APIConnectionError) {
        ms += Math.floor(Math.random() * 300);
      } else throw error;
      await delay(ms);
    }
  }
}
