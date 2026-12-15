import Anthropic from "@anthropic-ai/sdk";
import { requireAnthropicKey } from "@/lib/env";

let client: Anthropic | undefined;
export function getClient() {
  return client ??= new Anthropic({ apiKey: requireAnthropicKey() });
}

export function optionalClient() {
  return process.env.ANTHROPIC_API_KEY ? getClient() : null;
}
