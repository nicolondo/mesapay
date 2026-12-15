import { expect, it } from "vitest";
import { contactIdentity } from "./wire";

const id = "573001234567@s.whatsapp.net";

it("el nombre de usuario que eligió el propio contacto no cuenta como nombre guardado", () => {
  // history.js rellena name con displayName || name || username.
  expect(contactIdentity({ id, name: "ana.cocina", username: "ana.cocina" })).toEqual([
    { jid: id, altJid: undefined, pushName: "ana.cocina", nameSource: "push" },
  ]);
  // Si además hay un nombre público o verificado, ese gana al usuario.
  expect(contactIdentity({ id, name: "ana.cocina", username: "ana.cocina", notify: "Ana" })[0])
    .toMatchObject({ pushName: "Ana", nameSource: "push" });
  expect(contactIdentity({ id, name: "ana.cocina", username: "ana.cocina", verifiedName: "Cocina de Ana" })[0])
    .toMatchObject({ pushName: "Cocina de Ana", nameSource: "verified" });
  // Un nombre guardado en la agenda sigue siendo «saved».
  expect(contactIdentity({ id, name: "Ana Gómez", username: "ana.cocina", notify: "Ana" })[0])
    .toMatchObject({ pushName: "Ana Gómez", nameSource: "saved" });
  expect(contactIdentity({ id, name: "Ana Gómez" })[0]).toMatchObject({ nameSource: "saved" });
});
