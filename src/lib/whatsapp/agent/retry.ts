import Anthropic from "@anthropic-ai/sdk";
import { setTimeout as wait } from "node:timers/promises";

export async function retry<T>(send: () => Promise<T>, signal?: AbortSignal,
  delay: (ms: number) => Promise<void> = ms => wait(ms, undefined, { signal })) {
  for (let attempt = 0; ; attempt++) {
    try { return await send(); }
    catch (error) {
      if (signal?.aborted || attempt >= 2) throw error;
      if (error instanceof Anthropic.APIError && error.headers?.get("x-should-retry") === "false") throw error;
      let ms = 500 * 2 ** attempt;
      if (error instanceof Anthropic.RateLimitError) {
        const detail = error.error as { error?: { details?: { error_code?: string } } };
        if (detail?.error?.details?.error_code === "enforced_spend_limit_reached") throw error;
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
