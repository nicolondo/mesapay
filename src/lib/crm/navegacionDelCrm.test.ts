import { beforeEach, describe, expect, it } from "vitest";
import {
  clasificarNavegacion, claveDeNavegacion, marcarPopstate, navegacionActual,
  olvidarPopstate, registrarNavegacion, reiniciarNavegacion,
} from "./navegacionDelCrm";

describe("la clasificación de una navegación", () => {
  it("es travesía sólo si se confirma el destino al que iba el `popstate`", () => {
    expect(clasificarNavegacion("/comercial/crm?origin=manual", "/comercial/crm?origin=manual")).toBe("travesia");
    expect(clasificarNavegacion("/comercial/crm?origin=manual", "/comercial/crm?")).toBe("push");
    expect(clasificarNavegacion(null, "/comercial/crm?")).toBe("push");
  });

  it("la clave de una URL es su ruta y su query normalizada", () => {
    expect(claveDeNavegacion("http://x.test/comercial/crm?origin=manual")).toBe("/comercial/crm?origin=manual");
    expect(claveDeNavegacion("http://x.test/comercial/crm")).toBe("/comercial/crm?");
  });
});

describe("la señal de navegación del área comercial", () => {
  beforeEach(() => reiniciarNavegacion());

  /** Una navegación confirmada: su commit publica y olvida la marca. */
  const navegar = (clave: string, porHistorial = false) => {
    if (porHistorial) marcarPopstate(clave);
    registrarNavegacion(clave); // render
    olvidarPopstate();          // commit
  };

  it("una carga de la página no es travesía", () => {
    expect(navegacionActual()).toBe("push");
  });

  it("distingue el push de la travesía", () => {
    navegar("/comercial/crm?origin=manual");
    expect(navegacionActual()).toBe("push");
    navegar("/comercial/crm/lead-1?");
    expect(navegacionActual()).toBe("push");
    navegar("/comercial/crm?origin=manual", true);
    expect(navegacionActual()).toBe("travesia");
  });

  it("un re-render sin cambio de ruta no sustituye la clasificación", () => {
    navegar("/comercial/crm?", true);
    expect(navegacionActual()).toBe("travesia");
    registrarNavegacion("/comercial/crm?"); // otro render de lo mismo
    expect(navegacionActual()).toBe("travesia");
  });

  it("un Atrás que NO llega a confirmarse no contamina la navegación siguiente", () => {
    // Es el defecto: se pulsa Atrás y, antes de que el listado monte, el
    // comercial pulsa Calendario y después Pipeline. Ese último push tiene
    // que leerse como push, no como travesía.
    navegar("/comercial/crm?origin=manual");
    navegar("/comercial/hoy?");
    // Atrás a la entrada de Manual... que no llega a confirmarse.
    marcarPopstate("/comercial/crm?origin=manual");
    navegar("/comercial/calendario?");      // el clic gana: push confirmado
    expect(navegacionActual()).toBe("push");
    navegar("/comercial/crm?");
    expect(navegacionActual()).toBe("push");
  });

  it("y tampoco si el clic interrumpido lleva directo al pipeline", () => {
    navegar("/comercial/crm?origin=manual");
    navegar("/comercial/hoy?");
    marcarPopstate("/comercial/crm?origin=manual");
    // El enlace del shell lleva a `/comercial/crm` SIN query: no es el destino
    // del Atrás, así que es un push y la caché recupera el filtro.
    navegar("/comercial/crm?");
    expect(navegacionActual()).toBe("push");
  });

  it("y un Atrás de verdad sigue siendo travesía aunque venga de un push", () => {
    navegar("/comercial/crm?origin=manual");
    navegar("/comercial/hoy?");
    navegar("/comercial/crm?origin=manual", true);
    expect(navegacionActual()).toBe("travesia");
  });

  it("la marca sólo vale para una navegación", () => {
    navegar("/comercial/crm?", true);
    expect(navegacionActual()).toBe("travesia");
    navegar("/comercial/crm/lead-1?");
    expect(navegacionActual()).toBe("push");
  });
});
