import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";

// Solo esta marca permite definir la primera clave desde una sesión iniciada.
// Un hash antiguo, vacío o corrupto nunca debe habilitar esa excepción.
const PREFIX = "magic-only:";

export async function createMagicOnlyPassword() {
  return PREFIX + await bcrypt.hash(randomBytes(32).toString("hex"), 10);
}

export function needsFirstPassword(hash: string) {
  return hash.startsWith(PREFIX);
}
