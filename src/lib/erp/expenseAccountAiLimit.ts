import { rateLimit } from "@/lib/rateLimit";

// «Sugerir con IA» de la cuenta del gasto: cada uso es una llamada de pago
// a Anthropic. Tope por COMERCIO (no por IP), por minuto y por día, con el
// mismo contador atómico en base de datos que `menuAiLimit.ts` (sirve con
// varios servidores). Holgado para quien registra gastos en serie.
export const EXPENSE_ACCOUNT_AI_PER_MINUTE = 15;
export const EXPENSE_ACCOUNT_AI_PER_DAY = 200;

export async function allowExpenseAccountAi(restaurantId: string): Promise<boolean> {
  return (
    (await rateLimit(`expense-account-ai:minute:${restaurantId}`, EXPENSE_ACCOUNT_AI_PER_MINUTE, 60)) &&
    (await rateLimit(`expense-account-ai:day:${restaurantId}`, EXPENSE_ACCOUNT_AI_PER_DAY, 86_400))
  );
}
