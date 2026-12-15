import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { secureApi } from "@/lib/secureApi";
import { dashboard, savePreference } from "@/lib/ai/models/admin";
import { usages } from "@/lib/ai/models/catalog";
import { reviewModels } from "@/lib/ai/models/review";
import { InvalidPreference } from "@/lib/ai/models/store";

const schema = z.object({ usage: z.enum(usages), model: z.string().min(1).max(160).nullable() }).strict();

async function handler(req: Request) {
  if ((await auth())?.user?.role !== "platform_admin") {
    return NextResponse.json({ error: "unauthorized" }, { status: 403 });
  }
  let failed = false;
  if (req.method === "PATCH") {
    const input = schema.safeParse(await req.json().catch(() => null));
    if (!input.success) return NextResponse.json({ error: "invalid" }, { status: 400 });
    try {
      await savePreference(input.data.usage, input.data.model);
    } catch (error) {
      if (error instanceof InvalidPreference) return NextResponse.json({ error: "invalid_model" }, { status: 409 });
      return NextResponse.json({ error: "save_failed" }, { status: 502 });
    }
  }
  if (req.method === "POST") {
    const review = await reviewModels(true);
    failed = review.failed > 0 || !review.checked;
  }
  const data = await dashboard();
  return NextResponse.json({ ...data, failed: failed || data.menuFailed }, { headers: { "Cache-Control": "no-store" } });
}

export const GET = secureApi(handler);
export const POST = secureApi(handler);
export const PATCH = secureApi(handler);
