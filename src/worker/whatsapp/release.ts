import { realpath } from "node:fs/promises";

export async function watchRelease(path: string) {
  const resolve = () => realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const initial = await resolve();
  return async () => initial !== null && await resolve() !== initial;
}
