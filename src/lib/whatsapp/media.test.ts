import { expect, it } from "vitest";
import { allowedMime, mediaFileName, parseRange, safeMediaRef } from "./media";
import type { MediaRef } from "./transport";

it("allows only the listed audio and image types, ignoring parameters and case", () => {
  expect(allowedMime("audio/ogg; codecs=opus")).toBe("audio/ogg");
  expect(allowedMime("IMAGE/JPEG")).toBe("image/jpeg");
  for (const mime of ["image/svg+xml", "text/html", "audio/wav", "video/mp4", "application/pdf", "", null, undefined]) {
    expect(allowedMime(mime)).toBeNull();
  }
  expect(mediaFileName("audio/ogg")).toBe("audio.ogg");
  expect(mediaFileName("image/webp")).toBe("image.webp");
});

it("parses a single byte range and reports unsatisfiable ones", () => {
  expect(parseRange(null, 100)).toBeNull();
  expect(parseRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
  expect(parseRange("bytes=0-1", 100)).toEqual({ start: 0, end: 1 });
  expect(parseRange("bytes=10-500", 100)).toEqual({ start: 10, end: 99 });
  expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
  expect(parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
  expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
  expect(parseRange("bytes=-0", 100)).toBe("unsatisfiable");
  // Sintaxis no válida o varios tramos: se sirve entero.
  for (const header of ["bytes=5-1", "bytes=0-1,4-5", "items=0-1", "bytes=-", "bytes=a-b"]) expect(parseRange(header, 100)).toBeNull();
});

it("validates a download reference before storing it", () => {
  const ref: MediaRef = {
    kind: "audio", remoteJid: "573001234567@s.whatsapp.net", mediaKey: Buffer.alloc(32).toString("base64"),
    directPath: "/v/t62/abc.enc?x=1", mimetype: "audio/ogg; codecs=opus", seconds: 5, ptt: true, fileLength: 10,
  };
  expect(safeMediaRef(ref, "audio")).toEqual({ ...ref, url: undefined, fileSha256: undefined, fileEncSha256: undefined });
  expect(safeMediaRef(ref, "image")).toBeUndefined();
  expect(safeMediaRef({ ...ref, mediaKey: "" }, "audio")).toBeUndefined();
  expect(safeMediaRef({ ...ref, directPath: undefined }, "audio")).toBeUndefined();
  expect(safeMediaRef({ ...ref, remoteJid: "123@g.us" }, "audio")).toBeUndefined();
  expect(safeMediaRef({ ...ref, directPath: undefined, url: "javascript:alert(1)" }, "audio")).toBeUndefined();
  expect(safeMediaRef({ ...ref, fileLength: -1, seconds: 1.5 }, "audio")).toMatchObject({ fileLength: undefined, seconds: undefined });
  expect(safeMediaRef({ ...ref, kind: "image", ptt: true }, "image")?.ptt).toBeUndefined();
});
