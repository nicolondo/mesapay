import { describe, expect, it } from "vitest";
import { canTogglePos, posSettingsPayload } from "./posSwitch";

describe("canTogglePos — los tres casos de la pantalla", () => {
  it("apagado y sin pantalla: NO se puede encender", () => {
    expect(canTogglePos({ screenShipped: false, enabled: false })).toBe(false);
  });

  it("ENCENDIDO y sin pantalla: sí se puede apagar (la vuelta atrás)", () => {
    expect(canTogglePos({ screenShipped: false, enabled: true })).toBe(true);
  });

  it("con la pantalla ya publicada, se puede en ambos sentidos", () => {
    expect(canTogglePos({ screenShipped: true, enabled: false })).toBe(true);
    expect(canTogglePos({ screenShipped: true, enabled: true })).toBe(true);
  });

  it("apagarlo lo vuelve a bloquear: no se puede re-encender sin pantalla", () => {
    // El dueño apaga (enabled pasa a false en la pantalla) y el
    // interruptor se cierra otra vez hasta que salga el POS.
    expect(canTogglePos({ screenShipped: false, enabled: false })).toBe(false);
  });
});

describe("posSettingsPayload — `enabled` sólo viaja si cambió", () => {
  const prefs = { tipSuggested: true, printTicket: null };

  it("cambiar SOLO una preferencia no manda `enabled`", () => {
    for (const initialEnabled of [true, false]) {
      const body = posSettingsPayload({ enabled: initialEnabled, initialEnabled, ...prefs });
      expect(body).not.toHaveProperty("enabled");
      expect(body).toEqual({ tipSuggested: true, printTicket: null });
    }
  });

  it("un comercio encendido que sólo toca la propina no choca con el 409", () => {
    // Éste era el fallo: se reenviaba `enabled: true` y el servidor
    // rechazaba el guardado entero.
    const body = posSettingsPayload({
      enabled: true,
      initialEnabled: true,
      tipSuggested: false,
      printTicket: true,
    });
    expect(body).not.toHaveProperty("enabled");
  });

  it("apagar sí manda `enabled: false`", () => {
    expect(
      posSettingsPayload({ enabled: false, initialEnabled: true, ...prefs }),
    ).toMatchObject({ enabled: false });
  });

  it("encender manda `enabled: true` (el servidor decide si lo acepta)", () => {
    expect(
      posSettingsPayload({ enabled: true, initialEnabled: false, ...prefs }),
    ).toMatchObject({ enabled: true });
  });

  it("las preferencias viajan siempre, cambien o no", () => {
    const body = posSettingsPayload({
      enabled: false,
      initialEnabled: false,
      tipSuggested: false,
      printTicket: false,
    });
    expect(body).toEqual({ tipSuggested: false, printTicket: false });
  });
});
