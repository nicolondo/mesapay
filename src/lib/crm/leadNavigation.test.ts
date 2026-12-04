import { describe, expect, it, vi } from "vitest";
import { navigateToLead } from "./leadNavigation";

/** Mínimo necesario: querySelector sobre los <a> que tenga la tarjeta. */
function card(hrefs: string[]) {
  const links = hrefs.map(href => ({ href, click: vi.fn() }));
  return {
    links,
    element: {
      querySelector: (selector: string) =>
        links.find(link => selector === `a[href="${link.href}"]`) ?? null,
    } as unknown as Element,
  };
}

describe("navigateToLead", () => {
  it("navega por el enlace de la tarjeta para dejar la procedencia en el historial", () => {
    const { links, element } = card(["/comercial/crm/lead-1"]);
    const push = vi.fn();
    navigateToLead(element, "lead-1", push);
    expect(links[0].click).toHaveBeenCalledOnce();
    expect(push).not.toHaveBeenCalled();
  });

  it("no confunde el enlace de otro lead de la misma columna", () => {
    const { links, element } = card(["/comercial/crm/lead-1", "/comercial/crm/lead-2"]);
    const push = vi.fn();
    navigateToLead(element, "lead-2", push);
    expect(links[0].click).not.toHaveBeenCalled();
    expect(links[1].click).toHaveBeenCalledOnce();
  });

  it("cae al router cuando la tarjeta no tiene el enlace", () => {
    const push = vi.fn();
    navigateToLead(card(["/comercial/crm/otro"]).element, "lead-1", push);
    expect(push).toHaveBeenCalledWith("/comercial/crm/lead-1");
  });

  it("cae al router sin tarjeta", () => {
    const push = vi.fn();
    navigateToLead(null, "lead-1", push);
    expect(push).toHaveBeenCalledWith("/comercial/crm/lead-1");
  });
});
