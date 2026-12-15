"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { isTypingTarget } from "./posKeyboard";
import { scrollDialogStickyHeaderNestedOp } from "@/components/ui/scrollDialogStickyHeader";
import {
  clampQty,
  defaultSelections,
  missingRequiredGroups,
  unitPriceCents,
  type PosMenuItem,
  type PosSelections,
} from "./posCart";

/**
 * Hoja de opciones de un plato en la caja.
 *
 * Está pensada para un cajero con fila: los grupos OBLIGATORIOS van
 * primero y arrancan con su opción por defecto si la tienen, las opciones
 * se eligen con los dedos o con el teclado (1-9 en el primer grupo sin
 * resolver), Enter agrega y Esc cancela. El precio de arriba se actualiza
 * con cada toque para que nadie tenga que sumar de cabeza.
 */
export function PosModifierSheet({
  item,
  money,
  onAdd,
  onClose,
}: {
  item: PosMenuItem;
  money: (cents: number) => string;
  onAdd: (args: { selections: PosSelections; notes: string | null; qty: number }) => void;
  onClose: () => void;
}) {
  const t = useTranslations("opPos");
  const [selections, setSelections] = useState<PosSelections>(() => defaultSelections(item));
  const [notes, setNotes] = useState("");
  const [qty, setQty] = useState(1);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Los obligatorios primero: es lo que hay que resolver sí o sí.
  const groups = [...item.modifiers].sort(
    (a, b) => Number(Boolean(b.required)) - Number(Boolean(a.required)),
  );
  const missing = missingRequiredGroups(item, selections);
  const canAdd = missing.length === 0;
  const unit = unitPriceCents(item, selections);

  function toggle(groupId: string, type: "radio" | "checkbox", label: string) {
    setSelections((prev) => {
      if (type === "radio") return { ...prev, [groupId]: label };
      const current = prev[groupId];
      const list = Array.isArray(current) ? current : current ? [current] : [];
      return {
        ...prev,
        [groupId]: list.includes(label) ? list.filter((l) => l !== label) : [...list, label],
      };
    });
  }

  function isOn(groupId: string, label: string): boolean {
    const current = selections[groupId];
    return Array.isArray(current) ? current.includes(label) : current === label;
  }

  // El foco entra a la hoja para que el teclado funcione de inmediato, y
  // vuelve al salir a donde estaba: cerrar la hoja con Esc tiene que
  // dejar al cajero donde la abrió, no al principio de la página.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => before?.focus?.();
  }, []);

  /** Lo enfocable de la hoja, en orden, para que Tab no se escape. */
  function focusables(): HTMLElement[] {
    const root = dialogRef.current;
    if (!root) return [];
    return [
      ...root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), textarea, input, select, [href], [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((el) => el.offsetParent !== null || el === document.activeElement);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    // FOCO CONTENIDO. La hoja dice `aria-modal`, así que el Tab no puede
    // llevarse a la persona a la pantalla de atrás —que sigue ahí,
    // tapada— y menos a un lector de pantalla.
    if (e.key === "Tab") {
      const list = focusables();
      if (list.length === 0) return;
      const first = list[0];
      const last = list[list.length - 1];
      const current = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (current === first || current === dialogRef.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && current === last) {
        e.preventDefault();
        first.focus();
      }
      return;
    }
    // LOS ATAJOS NO ENTRAN EN UN CAMPO DE TEXTO. Escribir «2» en la nota
    // elegía la segunda opción del tamaño —y le sumaba su recargo— y la
    // nota se quedaba vacía; Enter desde el textarea agregaba el plato en
    // vez de hacer un salto de línea.
    if (isTypingTarget(e.target as HTMLElement | null)) return;
    if (e.key === "Enter" && canAdd) {
      e.preventDefault();
      onAdd({ selections, notes: notes.trim() || null, qty });
      return;
    }
    // 1-9 eligen en el primer grupo que falte por resolver; si no falta
    // ninguno, en el primero del plato. Así el caso común —«Grande»— es
    // una tecla.
    const digit = Number(e.key);
    if (!Number.isInteger(digit) || digit < 1 || digit > 9) return;
    const target = missing[0] ?? groups[0];
    const opt = target?.opts[digit - 1];
    if (!opt) return;
    e.preventDefault();
    toggle(target.id, target.type, opt.label);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-ink/40 p-0 md:p-6"
      onClick={onClose}
      role="presentation"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={item.name}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onClick={(e) => e.stopPropagation()}
        className="w-full md:max-w-xl bg-op-surface border border-op-border rounded-t-3xl md:rounded-3xl max-h-[92dvh] overflow-y-auto outline-none"
      >
        <div className={scrollDialogStickyHeaderNestedOp + " gap-4"}>
          <div className="min-w-0">
            <div className="font-mono text-[10px] tracking-[0.16em] uppercase text-op-muted">
              {t("sheetEyebrow")}
            </div>
            <h2 className="text-xl font-semibold mt-1 truncate">{item.name}</h2>
          </div>
          <div className="text-right shrink-0">
            <div className="font-mono text-2xl font-semibold tabular">{money(unit)}</div>
            {unit !== item.priceCents && (
              <div className="font-mono text-[10px] tracking-[0.14em] uppercase text-op-muted mt-0.5">
                {t("sheetBasePrice", { amount: money(item.priceCents) })}
              </div>
            )}
          </div>
        </div>

        <div className="px-5 py-2">
          {groups.map((g) => (
            <div key={g.id} className="py-3 border-b border-op-border last:border-b-0">
              <div className="flex items-center gap-2 mb-2.5">
                <h3 className="text-sm font-semibold">{g.label}</h3>
                {g.required ? (
                  <span className="font-mono text-[10px] tracking-[0.1em] uppercase px-1.5 py-0.5 rounded bg-[#C98A2E]/20 text-[#8F6828]">
                    {t("sheetRequired")}
                  </span>
                ) : (
                  <span className="font-mono text-[10px] tracking-[0.1em] uppercase text-op-muted">
                    {g.type === "checkbox" ? t("sheetOptionalMany") : t("sheetOptional")}
                  </span>
                )}
              </div>
              <div className="flex gap-2 flex-wrap" role="group" aria-label={g.label}>
                {g.opts.map((o) => {
                  const on = isOn(g.id, o.label);
                  return (
                    <button
                      key={o.label}
                      type="button"
                      role={g.type === "radio" ? "radio" : "checkbox"}
                      aria-checked={on}
                      onClick={() => toggle(g.id, g.type, o.label)}
                      className={
                        "min-h-[44px] px-4 rounded-[10px] border text-sm inline-flex items-center gap-2 transition-colors " +
                        (on
                          ? "bg-ink text-bone border-ink"
                          : "bg-op-surface border-op-border-2 hover:border-hairline-2")
                      }
                    >
                      <span>{o.label}</span>
                      {!!o.priceDeltaCents && (
                        <span className="font-mono text-[11px] opacity-70">
                          {o.priceDeltaCents > 0 ? "+" : ""}
                          {money(o.priceDeltaCents)}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          <div className="py-3">
            <h3 className="text-sm font-semibold mb-2">{t("sheetNotes")}</h3>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxLength={240}
              rows={2}
              placeholder={t("sheetNotesPlaceholder")}
              className="w-full rounded-[10px] border border-op-border-2 bg-op-bg px-3 py-2 text-sm resize-y focus:outline-none focus:ring-2 focus:ring-op-accent/40"
            />
          </div>
        </div>

        <div className="sticky bottom-0 bg-op-bg border-t border-op-border px-5 py-3.5 flex items-center gap-3">
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setQty((q) => clampQty(q - 1))}
              aria-label={t("qtyMinus")}
              className="w-11 h-11 rounded-[10px] border border-op-border-2 bg-op-surface text-lg"
            >
              −
            </button>
            <span className="min-w-[2.2rem] text-center font-mono text-lg font-semibold tabular">
              {qty}
            </span>
            <button
              type="button"
              onClick={() => setQty((q) => clampQty(q + 1))}
              aria-label={t("qtyPlus")}
              className="w-11 h-11 rounded-[10px] border border-op-border-2 bg-op-surface text-lg"
            >
              +
            </button>
          </div>
          <button
            type="button"
            disabled={!canAdd}
            onClick={() => onAdd({ selections, notes: notes.trim() || null, qty })}
            className="flex-1 h-12 rounded-[10px] bg-terracotta text-bone text-base font-semibold disabled:opacity-40"
          >
            {canAdd
              ? t("sheetAdd", { amount: money(unit * qty) })
              : t("sheetPickFirst", { group: missing[0]?.label ?? "" })}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="mp-btn mp-btn--secondary shrink-0"
          >
            {t("cancel")}
          </button>
        </div>
      </div>
    </div>
  );
}
