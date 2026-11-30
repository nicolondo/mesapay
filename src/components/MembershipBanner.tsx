import Link from "next/link";
import type { ReactNode } from "react";

/**
 * Los textos NO usan el token de color directo: a 11 px sobre el fondo
 * aguado de la propia franja se quedaban cortos de contraste. El rojo del
 * token (`--danger`, #B23A2E) daba 4,37:1 sobre el #ECD9D4 que resulta de
 * `bg-danger/15`, por debajo del 4,5:1 que pide AA. #9C3025 da 5,39:1 sin
 * tocar `--danger`, que se sigue usando para el fondo y el borde. El ámbar
 * va con la misma idea (#7F5A1F sobre su fondo, 4,97:1).
 */
const TONES = {
  /** Por vencer: ámbar. Avisa sin alarmar. */
  warn: "bg-[#C98A2E]/15 border-[#C98A2E]/40 text-[#7F5A1F] focus-visible:outline-[#7F5A1F]",
  /** Vencida: rojo. Es un bloqueo inminente del acceso. */
  danger: "bg-danger/15 border-danger/30 text-[#9C3025] focus-visible:outline-[#9C3025]",
} as const;

/**
 * Franja de aviso de la mensualidad (por vencer / vencida). Hermana de
 * ImpersonationBar y con su misma densidad: UNA sola línea en cualquier
 * ancho, sin `flex-wrap` — el wrap partía el enlace a un segundo renglón y
 * en el celular la franja se comía ~68 px de alto del panel.
 *
 * Toda la franja es el enlace a Configuración → Suscripción, así que el
 * destino se alcanza tocando en cualquier parte. En el celular el texto del
 * enlace se va al lector de pantalla (queda en el nombre accesible, detrás
 * del mensaje) y en su lugar aparece un chevron, así el mensaje con la fecha
 * entra entero en la única línea. En md+ el enlace vuelve a verse con su
 * texto, como siempre.
 *
 * El alto es 30,75 px (los 29,75 de la franja de impersonación más el borde
 * que la separa de lo de abajo) y la franja responde al toque en ese alto y
 * en todo el ancho — nada más. Hubo un ::after que la estiraba a 44 px y se
 * comía las primeras filas de píxeles de «Nueva orden» y «Ir a una sección»:
 * un aviso no puede quitarle toques a los controles vecinos. Una franja de
 * 30,75 px por el ancho entero sobra para WCAG 2.2 AA (mínimo 24 px) y, al
 * no salirse de su caja, no hay forma de que invada nada.
 */
export function MembershipBanner({
  tone,
  message,
  actionLabel,
  href,
  keepActionVisible = false,
}: {
  /** Severidad del aviso: `warn` por vencer, `danger` vencida. */
  tone: keyof typeof TONES;
  /** El aviso en sí (admite `t.rich`, p. ej. con el titular en negrita). */
  message: ReactNode;
  /** Texto del enlace ("Ver mi suscripción", "Pagar ahora"…). */
  actionLabel: string;
  /** Destino del enlace. */
  href: string;
  /**
   * `true` deja el texto del enlace a la vista también en el celular, a
   * costa de recortar más el mensaje. Se usa en la franja de vencida: ahí
   * el llamado a pagar es lo urgente y no puede quedar sólo en el chevron.
   */
  keepActionVisible?: boolean;
}) {
  return (
    <Link
      href={href}
      className={`print:hidden shrink-0 flex min-w-0 items-center gap-2 border-b px-3 text-[11px] leading-tight focus-visible:outline-2 focus-visible:outline-offset-2 md:px-6 md:text-sm md:leading-5 ${TONES[tone]}`}
    >
      <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap py-2 md:whitespace-normal">
        {message}
      </span>
      {/* `max-md:sr-only` lo saca de la vista en el celular SIN sacarlo del
          nombre accesible del enlace: el lector de pantalla sigue diciendo
          el mensaje y, detrás, a dónde lleva. En md+ vuelve a verse. */}
      <span
        className={`shrink-0 whitespace-nowrap font-semibold underline underline-offset-2 ${
          keepActionVisible ? "" : "max-md:sr-only"
        }`}
      >
        {actionLabel}
      </span>
      <svg
        aria-hidden
        className="shrink-0 md:hidden"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="m9 6 6 6-6 6" />
      </svg>
    </Link>
  );
}
