import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import { ENCRYPTED_BYTES_OVERHEAD, decrypt, decryptBytes, encrypt, encryptBytes } from "./crypto";

// La clave sin el resto del entorno validado de la aplicación.
const key = vi.hoisted(() => ({ value: "" }));
vi.mock("./env", () => ({ requireSecretKey: () => key.value }));
key.value = randomBytes(32).toString("hex");

it("round-trips binary data with the same iv||tag||data layout as the string variant", () => {
  const data = randomBytes(256 * 1024 + 3);
  const sealed = encryptBytes(data);
  expect(sealed.length).toBe(data.length + ENCRYPTED_BYTES_OVERHEAD);
  expect(decryptBytes(sealed).equals(data)).toBe(true);
  // Mismo formato: el sobre binario en base64 es un sobre de texto válido.
  const text = Buffer.from("nota de voz", "utf8");
  expect(decrypt(encryptBytes(text).toString("base64"))).toBe("nota de voz");
  expect(decryptBytes(Buffer.from(encrypt("imagen"), "base64")).toString("utf8")).toBe("imagen");
  // Un IV nuevo cada vez.
  expect(encryptBytes(data).equals(sealed)).toBe(false);
});

it("accepts a Uint8Array view (Prisma Bytes) and rejects tampered or short payloads", () => {
  const sealed = encryptBytes(Buffer.from("abc"));
  const padded = new Uint8Array(sealed.length + 8);
  padded.set(sealed, 4);
  expect(decryptBytes(padded.subarray(4, 4 + sealed.length)).toString()).toBe("abc");
  const tampered = Buffer.from(sealed);
  tampered[tampered.length - 1] ^= 1;
  expect(() => decryptBytes(tampered)).toThrow();
  expect(() => decryptBytes(Buffer.alloc(10))).toThrow("ciphertext too short");
  expect(decryptBytes(encryptBytes(Buffer.alloc(0))).length).toBe(0);
});
