import { beforeEach, describe, expect, it } from "vitest";
import {
  caducarDestinoPendiente, caducarSiFueUnEnlace, esTravesia, llegamosPorTravesiaA,
  marcarPopstate, rutaDeNavegacion, rutaPendienteDelPopstate,
} from "./navegacionDelCrm";

const EN = (ruta: string) => `http://local.test${ruta}`;

describe("la ruta de una navegación", () => {
  it("es la ruta sola: ni query ni hash", () => {
    expect(rutaDeNavegacion(EN("/comercial/crm?origin=manual"))).toBe("/comercial/crm");
    expect(rutaDeNavegacion(EN("/comercial/crm"))).toBe("/comercial/crm");
    expect(rutaDeNavegacion(EN("/comercial/crm#x"))).toBe("/comercial/crm");
    expect(rutaDeNavegacion(EN("/comercial/crm/lead-1"))).toBe("/comercial/crm/lead-1");
  });
});

describe("esTravesia", () => {
  it("es travesía si el `popstate` pendiente iba a esa pantalla", () => {
    expect(esTravesia("/comercial/crm", "/comercial/crm")).toBe(true);
    expect(esTravesia("/comercial/crm", "/comercial/hoy")).toBe(false);
    expect(esTravesia("/comercial/crm", "/comercial/crm/lead-1")).toBe(false);
    expect(esTravesia(null, "/comercial/crm")).toBe(false);
  });
});

describe("la marca del `popstate`", () => {
  beforeEach(() => caducarDestinoPendiente());

  it("leerla no la consume: el render puede leerla las veces que haga falta", () => {
    marcarPopstate("/comercial/crm");
    expect(llegamosPorTravesiaA("/comercial/crm")).toBe(true);
    expect(llegamosPorTravesiaA("/comercial/crm")).toBe(true);
    // Y una lectura de otra URL tampoco la borra: leer no escribe. Es lo que
    // hace que un render descartado por React no deje rastro.
    expect(llegamosPorTravesiaA("/comercial/hoy")).toBe(false);
    expect(rutaPendienteDelPopstate()).toBe("/comercial/crm");
    expect(llegamosPorTravesiaA("/comercial/crm")).toBe(true);
  });

  it("un `popstate` a una pantalla de fuera del CRM no es travesía del listado", () => {
    marcarPopstate("/admin/restaurants");
    expect(llegamosPorTravesiaA("/comercial/crm")).toBe(false);
  });

  it("sin marca —primera carga o recarga— es push", () => {
    expect(rutaPendienteDelPopstate()).toBeNull();
    expect(llegamosPorTravesiaA("/comercial/crm")).toBe(false);
  });

  it("el montaje del listado la cierra", () => {
    marcarPopstate("/comercial/crm");
    expect(llegamosPorTravesiaA("/comercial/crm")).toBe(true);
    caducarDestinoPendiente();
    expect(llegamosPorTravesiaA("/comercial/crm")).toBe(false);
  });
});

/** El clic en un enlace caduca la marca. La decisión está separada del
 *  listener para poder probarla sin DOM (los unitarios corren en node). */
describe("un clic en un enlace caduca la marca", () => {
  /** Lo que llega del evento: algo con `closest`, como un elemento. */
  const objetivo = (enlaceCercano: boolean) => ({
    closest: (selector: string) => (enlaceCercano && selector === "a[href]" ? {} : null),
  }) as unknown as EventTarget;

  beforeEach(() => caducarDestinoPendiente());

  it("un Atrás interrumpido por un clic en un enlace no se lee como travesía", () => {
    marcarPopstate("/comercial/crm");
    caducarSiFueUnEnlace(objetivo(true));
    expect(rutaPendienteDelPopstate()).toBeNull();
    expect(llegamosPorTravesiaA("/comercial/crm")).toBe(false);
  });

  it("un clic que no cae en un enlace no la toca", () => {
    marcarPopstate("/comercial/crm");
    caducarSiFueUnEnlace(objetivo(false));
    expect(llegamosPorTravesiaA("/comercial/crm")).toBe(true);
  });

  it("y un clic sin objetivo tampoco", () => {
    marcarPopstate("/comercial/crm");
    caducarSiFueUnEnlace(null);
    expect(llegamosPorTravesiaA("/comercial/crm")).toBe(true);
  });
});
