import type { WaChat } from "@prisma/client";
import { lockActiveLease, sessionOpen } from "../store/connection";
import { storeTransaction } from "../store/retry";
import { hasSummaryTriggers } from "./summary";

// El control previo al catálogo no cubre la espera ni el cambio de modelo.
// Esperar también una exclusión en curso. El commit precede a la red.
export function providerGate(epoch: number, owner: string, chat: WaChat, runId: string,
  allowed: (current: WaChat) => boolean, summaryGeneration?: number) {
  return async () => {
    const valid = await storeTransaction(async tx => {
      if (!await lockActiveLease(tx, epoch)) return false;
      const state = await tx.waConnection.findUniqueOrThrow({ where: { id: "platform" } });
      if (!sessionOpen(state) || !state.agentEnabled || state.ownerUserId !== owner) return false;
      if (summaryGeneration !== undefined) {
        const [config] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "WaAgentSettings" WHERE id = 'platform' AND "summariesEnabled"
            AND "summaryGeneration" = ${summaryGeneration} FOR SHARE`;
        if (!config || !await hasSummaryTriggers(tx)) return false;
      }
      const [current] = await tx.$queryRaw<WaChat[]>`SELECT * FROM "WaChat" WHERE id = ${chat.id} FOR SHARE`;
      if (!current || !allowed(current) || summaryGeneration !== undefined && current.summaryEnc !== chat.summaryEnc) return false;
      return !!await tx.waAgentRun.findFirst({ where: { id: runId, chatId: chat.id, outcome: null,
        lastInboundMessageId: { not: null } }, select: { id: true } });
    });
    if (!valid) throw new Error("WA_CANCELLED");
  };
}
