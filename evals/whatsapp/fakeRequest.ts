import Anthropic from "@anthropic-ai/sdk";

type Request = { messages: readonly { role: string }[] };

// Los dobles del agente y del juez comparten el contrato de Messages.
// Aquí no se usan herramientas de servidor que permitan system tras assistant.
export function checkedFake<T extends Request, R>(respond: (request: T, signal?: AbortSignal) => Promise<R>) {
  return async (request: T, signal?: AbortSignal) => {
    const { messages } = request;
    const valid = messages[0]?.role === "user" && messages.at(-1)?.role !== "assistant" &&
      messages.every(({ role }, i) => {
        const prev = messages[i - 1]?.role;
        if (role === "user") return !i || prev === "assistant";
        if (role === "assistant") return prev === "user" || prev === "system";
        return role === "system" && prev === "user" && (i === messages.length - 1 || messages[i + 1].role === "assistant");
      });
    if (!valid) throw new Anthropic.BadRequestError(400, {}, "WA_INVALID_MESSAGE_ROLES", new Headers());
    return respond(request, signal);
  };
}
