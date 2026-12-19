import { notFound } from "next/navigation";
import { operator } from "@/lib/rappi/api";
import { RappiError } from "@/lib/rappi/contract";

export default async function RappiLayout({ children }: { children: React.ReactNode }) {
  try { await operator(); } catch (err) { if (err instanceof RappiError) notFound(); throw err; }
  return children;
}
