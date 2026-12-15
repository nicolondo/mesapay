"use client";

import { useId, useState, type ReactNode } from "react";

/**
 * Explicación breve de un botón: aparece al pasar el cursor o al enfocarlo
 * con el teclado, va asociada con `aria-describedby` (los lectores de
 * pantalla la leen siempre, aunque no esté a la vista), se cierra con Escape
 * y se abre debajo o encima del botón, sin taparlo. En pantallas táctiles no
 * hay hover: lo importante tiene que estar también en la confirmación.
 */
export function Hint({ text, placement = "bottom", children }: {
  text: string;
  /** «top» cuando el botón está al pie de la pantalla (barra de acciones). */
  placement?: "bottom" | "top";
  children: (describedBy: string) => ReactNode;
}) {
  const id = useId();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const open = (hovered || focused) && !dismissed;
  return (
    <span className="wa-hint-anchor"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => { setHovered(false); setDismissed(false); }}
      onFocus={() => setFocused(true)}
      onBlur={() => { setFocused(false); setDismissed(false); }}
      onKeyDown={event => {
        if (event.key === "Escape" && open) { event.stopPropagation(); setDismissed(true); }
      }}>
      {children(id)}
      <span id={id} role="tooltip" className={`wa-hint wa-hint--${placement}${open ? " is-open" : ""}`}>{text}</span>
    </span>
  );
}
