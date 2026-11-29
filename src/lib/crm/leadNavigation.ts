/**
 * Entrar a un lead desde el pipeline.
 *
 * La tarjeta entera es clickeable, pero la navegación tiene que salir del
 * <a> real de la tarjeta: ese click es lo que deja la procedencia en la entrada
 * del historial (`mpScrollFrom`, ver src/components/ScrollerNavigationReset.tsx)
 * y gracias a eso el «volver» de la ficha puede ser un atrás de verdad, que
 * recupera la posición exacta del listado. Un push programático no deja huella
 * y el listado reaparecería arriba.
 */
export function navigateToLead(
  card: Element | null,
  leadId: string,
  push: (href: string) => void,
) {
  const href = `/comercial/crm/${leadId}`;
  const link = card?.querySelector<HTMLAnchorElement>(`a[href="${href}"]`);
  if (link) link.click();
  else push(href);
}
