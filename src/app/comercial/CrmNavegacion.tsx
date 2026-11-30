"use client";

import { useLayoutEffect } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { claveDeNavegacion, marcarPopstate, olvidarPopstate, registrarNavegacion } from "@/lib/crm/navegacionDelCrm";

/**
 * Clasifica cada navegación CONFIRMADA del área comercial en travesía (atrás,
 * adelante, `history.go`) o push, para que el listado sepa al montarse si la
 * entrada ya se había visitado. Ver `src/lib/crm/navegacionDelCrm.ts`.
 *
 * Vive en el layout del área, así que sobrevive a las navegaciones entre sus
 * pantallas y ve todas, incluidas las que ocurren con el listado desmontado.
 *
 * Se publica en el RENDER, no en un efecto, porque el listado lo necesita en
 * su primer render: ahí siembra sus filas con la caché, y hacerlo después
 * —aunque sea en un efecto de layout— deja un fotograma con la lista corta y
 * el scroll recortado, que es el defecto que arreglaron #645 y #667. Este
 * componente es hermano de `{children}` y va ANTES, así que su render precede
 * al del listado en el mismo commit.
 */
export function CrmNavegacion() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const clave = `${pathname}?${search}`;
  registrarNavegacion(clave);

  useLayoutEffect(() => {
    // En captura, antes que el router: la URL del destino ya está puesta.
    const anotarDestino = () => marcarPopstate(claveDeNavegacion(window.location.href));
    window.addEventListener("popstate", anotarDestino, true);
    return () => window.removeEventListener("popstate", anotarDestino, true);
  }, []);

  // La marca de `popstate` valía para la navegación que acaba de confirmarse.
  useLayoutEffect(() => { olvidarPopstate(); }, [clave]);

  return null;
}
