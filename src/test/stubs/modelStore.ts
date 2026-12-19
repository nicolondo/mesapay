import { preferredFor, type Usage, type Model } from "@/lib/ai/models/catalog";

export async function resolveModel(_client: unknown, usage: Usage): Promise<Model> {
  return {
    id: preferredFor(usage), maxTokens: 64000, released: 1, efforts: ["low", "medium", "high"],
    pdf_input: true, image_input: true, structured_outputs: true,
  };
}

export const needsVerification = () => false;
export async function markVerified() {}
