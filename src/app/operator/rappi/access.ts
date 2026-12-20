import "server-only";
import { cache } from "react";
import { notFound } from "next/navigation";
import { operator } from "@/lib/rappi/api";
import { RappiError } from "@/lib/rappi/contract";

// El layout y la página se renderizan en paralelo. Ambos deben resolver la
// falta de acceso como notFound, compartiendo la consulta sólo en esta petición.
export const rappiOperator = cache(async () => {
  try {
    return await operator();
  } catch (error) {
    if (error instanceof RappiError && (error.status === 403 || error.status === 404)) notFound();
    throw error;
  }
});
