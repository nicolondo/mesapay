// Arnés de diagnóstico de las pruebas del panel de WhatsApp (sólo pruebas).
//
// `secureApi` convierte cualquier excepción inesperada en un 500 y sólo
// registra el nombre del error. Aquí se envuelve el manejador que recibe
// para quedarse con la causa real —clase, código de Prisma, código SQLSTATE
// de PostgreSQL, código WA_* del almacén y los marcos de pila del repo—,
// NUNCA el mensaje, que puede llevar texto de chats. Si una prueba falla, la
// causa se añade al mensaje del fallo.
//
// Uso en cada archivo de pruebas del panel:
//   vi.mock("@/lib/secureApi", async importOriginal =>
//     (await import("./whatsapp-panel-harness")).withCapture(await importOriginal()));
//   installPanelErrorReport();
import { beforeEach, onTestFailed } from "vitest";

export type CapturedCause = {
  path: string;
  name: string;
  prismaCode: string | null;
  /** Código de error de Node (p. ej. ERR_OSSL_BAD_DECRYPT al descifrar con otra clave). */
  nodeCode: string | null;
  sqlState: string | null;
  storeCode: string | null;
  frames: string[];
};

const captured: CapturedCause[] = [];

/** Causas capturadas en la prueba en curso. */
export function panelErrors(): readonly CapturedCause[] {
  return captured;
}

function describeCause(error: unknown, path: string): CapturedCause {
  const err = error as { name?: string; code?: unknown; meta?: { code?: unknown }; message?: unknown; stack?: unknown; constructor?: { name?: string } };
  const message = typeof err?.message === "string" ? err.message : "";
  const code = typeof err?.code === "string" ? err.code : null;
  const metaCode = typeof err?.meta?.code === "string" ? err.meta.code : null;
  // Sólo códigos: SQLSTATE de 5 caracteres, P#### de Prisma, ERR_* de Node y WA_* del almacén.
  const sqlState = metaCode && /^[0-9A-Z]{5}$/.test(metaCode) ? metaCode
    : message.match(/Code: `([0-9A-Z]{5})`/)?.[1] ?? message.match(/\b(40P01|40001|55P03|57014|53300|25P02)\b/)?.[1] ?? null;
  const storeCode = message.match(/\b(WA_[A-Z_]+)\b/)?.[1] ?? null;
  const frames = typeof err?.stack === "string"
    ? err.stack.split("\n").map(line => line.match(/\((\/[^)]*\/(?:src|integration)\/[^)]+)\)|at (\/[^ ]*\/(?:src|integration)\/\S+)/))
      .filter((m): m is RegExpMatchArray => !!m).map(m => (m[1] ?? m[2]).replace(/^.*\/(src|integration)\//, "$1/")).slice(0, 6)
    : [];
  return {
    path: path.replace(/\/[a-z0-9]{20,}/g, "/:id"),
    name: err?.constructor?.name && err.constructor.name !== "Error" ? err.constructor.name : err?.name ?? typeof error,
    prismaCode: code && /^P\d{4}$/.test(code) ? code : null,
    nodeCode: code && /^ERR_[A-Z0-9_]+$/.test(code) ? code : null,
    sqlState,
    storeCode,
    frames,
  };
}

type SecureApiModule = typeof import("../src/lib/secureApi");

/**
 * Para vi.mock("@/lib/secureApi", async importOriginal => withCapture(await importOriginal())):
 * el secureApi real, con captura de causas.
 */
export function withCapture(actual: SecureApiModule): SecureApiModule {
  return {
    ...actual,
    secureApi: (<R extends Request, A extends unknown[]>(handler: (req: R, ...args: A) => Promise<Response>) =>
      actual.secureApi<R, A>(async (req, ...args) => {
        try {
          return await handler(req, ...args);
        } catch (error) {
          captured.push(describeCause(error, new URL(req.url).pathname));
          throw error;
        }
      })) as typeof actual.secureApi,
  };
}

/** Limpia la captura en cada prueba y la añade al fallo, si lo hay. */
export function installPanelErrorReport() {
  beforeEach(() => {
    captured.length = 0;
    onTestFailed(({ task }) => {
      if (!captured.length) return;
      const report = "\n[causas de 500 capturadas] " + JSON.stringify(captured);
      for (const error of task.result?.errors ?? []) error.message += report;
      console.error("wa_panel_500_causes", JSON.stringify(captured));
    });
  });
}
