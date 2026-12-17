import { rateLimit } from "@/lib/rateLimit";

// Decisión con IA de insumos parecidos: una llamada de pago por factura
// abierta con dudas. Tope por COMERCIO, por minuto y por día, con el mismo
// contador atómico en base de datos que la cuenta del gasto.
export const INGREDIENT_MATCH_AI_PER_MINUTE = 10;
export const INGREDIENT_MATCH_AI_PER_DAY = 150;

export async function allowIngredientMatchAi(restaurantId: string): Promise<boolean> {
  return (
    (await rateLimit(`ingredient-match-ai:minute:${restaurantId}`, INGREDIENT_MATCH_AI_PER_MINUTE, 60)) &&
    (await rateLimit(`ingredient-match-ai:day:${restaurantId}`, INGREDIENT_MATCH_AI_PER_DAY, 86_400))
  );
}
