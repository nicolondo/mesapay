import { db } from "@/lib/db";
import {
  possibleDuplicateDebit,
  sharedDebitTickets,
  type PossibleDuplicateDebit,
} from "@/lib/membership";

/**
 * Lo que la ficha del comercio enseña junto al historial cuando un cobro de la
 * mensualidad pinta a duplicado.
 */
export type DuplicateDebitSignals = {
  /** Un cobro confirmado a mano y otro del webhook, con tickets distintos. */
  pair: PossibleDuplicateDebit | null;
  /** Tickets de este comercio que figuran TAMBIÉN en otra ficha. */
  sharedTickets: string[];
};

/**
 * Señales DERIVADAS de los pagos: no dependen de que la auditoría del webhook
 * se haya escrito (ese insert puede fallar), y no se calculan sobre la página
 * del historial —el par sospechoso puede quedar fuera de las 12 filas que la
 * ficha muestra—, así que llevan su propia consulta.
 */
export async function duplicateDebitSignals(restaurantId: string): Promise<DuplicateDebitSignals> {
  const charges = await db.membershipPayment.findMany({
    where: { restaurantId, method: "kushki_card", kind: "recurring" },
    orderBy: { createdAt: "desc" },
    select: { method: true, kind: true, providerRef: true, recordedByEmail: true, createdAt: true },
  });
  const refs = charges
    .map((pay) => pay.providerRef)
    .filter((ref): ref is string => ref !== null);

  return {
    pair: possibleDuplicateDebit(charges),
    sharedTickets: sharedDebitTickets(charges, await debitTicketsElsewhere(restaurantId, refs)),
  };
}

/**
 * De esas referencias, las que están registradas FUERA de este comercio: un
 * ticket de Kushki identifica UN cobro, así que aparecer dos veces significa
 * que uno de los dos apuntes sobra.
 *
 * El `restaurantId: null` del OR no es decorativo: `MembershipPayment` es
 * `onDelete: SetNull`, así que al eliminar un comercio sus pagos sobreviven
 * huérfanos — y siguen contando como ingreso de la plataforma. Un
 * `{ not: restaurantId }` a secas los perdía, porque SQL lo traduce a
 * `NOT (restaurantId = $1)` y eso es NULL —nunca cierto— para esas filas.
 */
export async function debitTicketsElsewhere(
  restaurantId: string,
  refs: readonly string[],
): Promise<string[]> {
  if (!refs.length) return [];
  const rows = await db.membershipPayment.findMany({
    where: {
      providerRef: { in: [...refs] },
      OR: [{ restaurantId: null }, { restaurantId: { not: restaurantId } }],
    },
    select: { providerRef: true },
  });
  return rows.map((row) => row.providerRef).filter((ref): ref is string => ref !== null);
}
