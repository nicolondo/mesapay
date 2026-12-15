/** Lo que este módulo usa de un `<input>` (permite probarlo sin DOM). */
type SearchInput = Pick<
  HTMLInputElement,
  "value" | "setSelectionRange" | "addEventListener" | "removeEventListener"
> & { ownerDocument: { activeElement: unknown } };

/** Eventos que significan que el comensal ya empezó a escribir. */
const TYPING_EVENTS = ["keydown", "beforeinput", "input", "compositionstart"] as const;

/** Teclas que escriben o borran texto (no flechas, Tab, Shift…). */
function editsText(e: Event) {
  if (e.type !== "keydown") return e.type !== "input";
  const k = e as KeyboardEvent;
  if (k.ctrlKey || k.metaKey || k.altKey) return false;
  return k.key?.length === 1 || ["Unidentified", "Process", "Backspace", "Delete"].includes(k.key);
}

/**
 * Selecciona todo el texto del buscador al volver a tocarlo (Safari/iOS pone
 * el cursor al final después del foco, por eso se repite unos instantes).
 *
 * Si el comensal empieza a escribir antes de que termine, la primera tecla
 * reemplaza todo (se selecciona justo antes de que el motor la inserte) y
 * las repeticiones se cancelan: una reselección tardía con el texto ya
 * cambiado desordenaba lo tecleado («xyz» → «yzx»). También se cancelan si
 * el valor cambia por otra vía o el campo pierde el foco.
 *
 * Devuelve la función que cancela las repeticiones pendientes.
 */
export function selectAllSearchInput(el: SearchInput): () => void {
  const value = el.value;
  if (value.length === 0) return () => {};

  let cancelled = false;
  let frame: number | undefined;
  const timers: ReturnType<typeof setTimeout>[] = [];

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    if (frame !== undefined) cancelAnimationFrame(frame);
    for (const id of timers) clearTimeout(id);
    for (const type of TYPING_EVENTS) el.removeEventListener(type, onTyping, true);
  };

  const select = () => {
    if (cancelled) return;
    if (el.value !== value || el.ownerDocument.activeElement !== el) {
      cancel();
      return;
    }
    try {
      el.setSelectionRange(0, value.length);
    } catch {
      /* type=search en algunos motores */
    }
  };

  function onTyping(e: Event) {
    if (editsText(e)) select();
    cancel();
  }

  for (const type of TYPING_EVENTS) el.addEventListener(type, onTyping, true);
  select();
  if (cancelled) return cancel;
  frame = requestAnimationFrame(() => {
    frame = undefined;
    select();
    timers.push(setTimeout(select, 0));
    timers.push(
      setTimeout(() => {
        select();
        cancel();
      }, 50),
    );
  });
  return cancel;
}

/** Tras un toque en un campo con texto, el motor suele poner el caret al final; esto lo anula. */
export function onSearchInputPointerUp(el: SearchInput) {
  if (el.value.length === 0) return;
  selectAllSearchInput(el);
}

/** En táctil, al limpiar conviene cerrar el teclado con blur. */
export function shouldBlurSearchOnClear(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(pointer: coarse)").matches;
}
