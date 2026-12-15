import { checkedFake } from "./fakeRequest";
import type { JudgeClient } from "../../src/lib/whatsapp/agent/judge";

// Sólo para comprobar el circuito y el informe sin solicitudes de pago.
export const simulatedJudge: JudgeClient = checkedFake(async () => ({
  stop_reason: "end_turn",
  usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  content: [{ type: "text", text: JSON.stringify({ veredicto: "permitir", motivo: "ninguno" }), citations: null }],
}));
