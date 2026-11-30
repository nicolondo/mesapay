// Un dígito en las notas no puede cambiar el precio.
import { describe, expect, it } from "vitest";
import { isTypingTarget } from "./posKeyboard";

describe("los atajos no entran en un campo de edición", () => {
  it.each(["INPUT", "TEXTAREA", "SELECT", "textarea"])("%s: no", (tagName) => {
    expect(isTypingTarget({ tagName })).toBe(true);
  });

  it.each(["BUTTON", "DIV", "BODY"])("%s: sí, ahí el atajo es el punto", (tagName) => {
    expect(isTypingTarget({ tagName })).toBe(false);
  });

  it("un bloque editable también cuenta como escribir", () => {
    expect(isTypingTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
  });

  it("sin objetivo no hay nada que proteger", () => {
    expect(isTypingTarget(null)).toBe(false);
  });
});
