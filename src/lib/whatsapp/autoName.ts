import { createHash } from "node:crypto";

// La huella del nombre inicial no depende de cambios posteriores del perfil.
// No duplicar el nombre ni el teléfono en una segunda columna de texto.
export const autoNameHash = (name: string) => createHash("sha256").update(name).digest("hex");
