"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { resolveActiveHref } from "@/lib/operatorNav";
import type { NavEntry } from "./OperatorMobileMenu";

/**
 * Ítem activo de la nav para la URL actual (ruta + `?tab=`, porque las
 * pestañas de contabilidad tienen ítem propio). El menú se cierra ante
 * cualquier cambio de ruta o consulta, incluso al limpiar los filtros.
 *
 * `useSearchParams` no necesita Suspense acá: todo /operator es dinámico
 * (el layout lee cookies y sesión), nunca se prerenderiza.
 */
export function useActiveNav(items: readonly NavEntry[]): {
  activeHref: string | null;
  locationKey: string;
} {
  const pathname = usePathname();
  const search = useSearchParams();
  const tab = search.get("tab");
  return {
    activeHref: resolveActiveHref(items, { pathname, tab }),
    locationKey: `${pathname ?? ""}?${search}`,
  };
}
