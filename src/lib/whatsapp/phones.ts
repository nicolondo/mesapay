// WhatsApp conserva algunos números móviles en el formato anterior al
// cambio de numeración. No añadir un noveno dígito a líneas fijas de Brasil.
export function phoneVariants(phone: string): string[] {
  const rules: [RegExp, string][] = [
    [/^\+521(\d{10})$/, "+52$1"], [/^\+52(\d{10})$/, "+521$1"],
    [/^\+549(\d{10})$/, "+54$1"], [/^\+54(\d{10})$/, "+549$1"],
    [/^\+55(\d{2})9([6-9]\d{7})$/, "+55$1$2"], [/^\+55(\d{2})([6-9]\d{7})$/, "+55$19$2"],
  ];
  for (const [pattern, replacement] of rules) if (pattern.test(phone)) return [phone, phone.replace(pattern, replacement)];
  return [phone];
}
