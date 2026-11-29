// These endpoints accept small protocol documents, including chunked requests.
export async function requestText(
  req: Request,
  limit = 32_768,
): Promise<string | null> {
  if (Number(req.headers.get("content-length")) > limit || !req.body)
    return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    reader.releaseLock();
  }
}
export async function requestJson(
  req: Request,
  limit?: number,
): Promise<unknown> {
  const text = await requestText(req, limit);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
export async function oauthForm(req: Request) {
  if (
    req.headers.get("content-type")?.split(";")[0] !==
    "application/x-www-form-urlencoded"
  )
    return null;
  const text = await requestText(req);
  if (!text) return null;
  const form = new URLSearchParams(text);
  return new Set(form.keys()).size === form.size ? form : null;
}
