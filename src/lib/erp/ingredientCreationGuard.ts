// Barrera del SERVIDOR antes de crear insumos (confirmar factura, alta
// manual, importación de inventario): no se puede saltar desde el cliente
// ni desde otra pestaña.
//
// Dentro de la transacción toma el candado del catálogo del comercio
// (`lockStock`, el mismo que usan archivar insumos, el stock y los alias de
// facturas), vuelve a leer el catálogo y ejecuta el buscador de parecidos.
// Si hay un candidato fuerte que la petición no confirmó explícitamente como
// distinto («es un insumo nuevo»), la creación se rechaza con sus
// candidatos. Con el candado, dos confirmaciones simultáneas del mismo
// producto nuevo se ordenan: la segunda ve el insumo que creó la primera.
import type { Prisma } from "@prisma/client";
import { withFormerNames } from "./ingredientMergeHistory";
import { lockStock } from "@/lib/orderLock";
import {
  prepareCatalog,
  sameNewEntry,
  unacknowledgedStrongCandidates,
  type CandidateMeasureKind,
  type CatalogIngredient,
  type IngredientCandidate,
} from "./ingredientCandidates";

/** Lo que viaja al cliente de cada candidato (sin datos de otros comercios). */
export type SimilarCandidateView = Pick<
  IngredientCandidate,
  "id" | "name" | "measureKind" | "active" | "score" | "strong" | "sameCore" | "looksSame" | "reasons" | "conflicts"
>;

export function candidateView(c: IngredientCandidate): SimilarCandidateView {
  return {
    id: c.id, name: c.name, measureKind: c.measureKind, active: c.active, score: c.score,
    strong: c.strong, sameCore: c.sameCore, looksSame: c.looksSame, reasons: c.reasons, conflicts: c.conflicts,
  };
}

/** Una o más creaciones chocan con insumos parecidos sin confirmar. */
export class SimilarIngredientError extends Error {
  constructor(public readonly items: { index: number; candidates: SimilarCandidateView[] }[]) {
    super("similar_ingredient");
    this.name = "SimilarIngredientError";
  }
}

/** Máximo de confirmaciones «es distinto» por creación (el cliente manda las que vio). */
export const MAX_ACKNOWLEDGED = 50;

export type CreationGuard = {
  /** Catálogo leído bajo el candado (incluye archivados). */
  catalog: CatalogIngredient[];
  /** Candidatos fuertes sin confirmar para crear un insumo descrito por `texts`. */
  unconfirmed(texts: string[], acknowledged?: Iterable<string>): SimilarCandidateView[];
  /**
   * Un insumo creado en esta MISMA petición con el mismo núcleo y medida
   * («Queso paipa» y «QUESO PAIPA» en dos líneas): se reutiliza en vez de
   * crear dos.
   */
  sameAsCreated(name: string, measureKind: CandidateMeasureKind): string | null;
  remember(created: CatalogIngredient): void;
};

export async function ingredientCreationGuard(
  tx: Prisma.TransactionClient,
  restaurantId: string,
): Promise<CreationGuard> {
  await lockStock(tx, restaurantId);
  const rows = await tx.ingredient.findMany({
    where: { restaurantId },
    select: { id: true, name: true, measureKind: true, active: true, mergeHistory: true },
  });
  const catalog = rows.map(withFormerNames);
  const prepared = prepareCatalog(catalog);
  const created: CatalogIngredient[] = [];
  return {
    catalog,
    unconfirmed(texts, acknowledged = []) {
      return unacknowledgedStrongCandidates(texts, prepared, acknowledged).slice(0, 5).map(candidateView);
    },
    sameAsCreated(name, measureKind) {
      // La MISMA regla que el aviso «¿uno solo o dos?» (`similarNewEntries`):
      // mismo nombre literal y misma unidad → el primero que se creó. Con otra
      // unidad, o con otro nombre («… artesanal»), siguen siendo dos.
      const exact = created.find((c) => c.name === name && c.measureKind === measureKind);
      return (exact ?? created.find((c) => sameNewEntry(c, { name, measureKind })))?.id ?? null;
    },
    remember(item) {
      created.push(item);
    },
  };
}
