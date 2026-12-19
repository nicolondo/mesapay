import type { ModelInfo } from "@anthropic-ai/sdk/resources/models";
import defaults from "./defaults.json";

const general = { family: "haiku", env: "ANTHROPIC_MODEL", model: defaults.general, needs: [] } as const;
export const registry = {
  insights: { family: "sonnet", env: "ANTHROPIC_INSIGHTS_MODEL", model: defaults.insights, needs: [] },
  documents: { ...general, needs: ["image_input", "pdf_input"] },
  translation: general,
  // Pide JSON con output_config.format: un reemplazo debe admitirlo.
  chart: { ...general, needs: ["structured_outputs"] },
  // Insumos parecidos en facturas de compra: JSON con output_config.format.
  ingredientMatch: { ...general, needs: ["structured_outputs"] },
  menu: general,
  whatsapp: { family: "opus", env: "WHATSAPP_AGENT_MODEL", model: defaults.whatsapp, needs: ["structured_outputs"] },
  judge: { family: "haiku", env: "WHATSAPP_JUDGE_MODEL", model: defaults.judge, needs: ["structured_outputs"] },
  // Resumen incremental de cada chat: la familia más económica.
  whatsappSummary: { family: "haiku", env: "WHATSAPP_SUMMARY_MODEL", model: defaults.whatsappSummary, needs: ["structured_outputs"] },
} as const;

export type Usage = keyof typeof registry;
export const usages = Object.keys(registry) as Usage[];
export const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = typeof efforts[number];

export type Model = {
  id: string;
  released: number;
  canonical?: string;
  maxTokens: number | null;
  efforts: Effort[];
  image_input: boolean | null;
  pdf_input: boolean | null;
  structured_outputs: boolean | null;
};

export function describeModel(info: ModelInfo): Model {
  const c = info.capabilities;
  return {
    id: info.id, released: Date.parse(info.created_at) || 0,
    maxTokens: info.max_tokens && info.max_tokens > 0 ? info.max_tokens : null,
    efforts: efforts.filter(level => c?.effort?.supported !== false && c?.effort?.[level]?.supported !== false),
    image_input: c?.image_input?.supported ?? null,
    pdf_input: c?.pdf_input?.supported ?? null,
    structured_outputs: c?.structured_outputs?.supported ?? null,
  };
}

// Sin datos publicados se conserva exactamente el pedido original.
export function unverified(id: string): Model {
  return { id, released: 0, maxTokens: null, efforts: [...efforts],
    image_input: null, pdf_input: null, structured_outputs: null };
}

export function override(usage: Usage) {
  return process.env[registry[usage].env]?.trim() || null;
}

export function preferredFor(usage: Usage, saved?: string | null) {
  return override(usage) || saved || registry[usage].model;
}

// Sólo IDs estables. No confundir un sufijo de fecha con una versión menor.
// Los metadatos del proveedor, nunca el nombre, deciden capacidades y límites.
function family(id: string) {
  return /^claude-(opus|sonnet|haiku)-\d+(?:-\d{1,2})?(?:-\d{8})?$/.exec(id)?.[1]
    ?? /^claude-\d+(?:-\d{1,2})?-(opus|sonnet|haiku)(?:-\d{8})?$/.exec(id)?.[1];
}

export type Selection = {
  preferred: string;
  effective: string | null;
  changedAt: string;
  /** El reemplazo ya respondió bien a este uso. Se pierde al cambiar la selección. */
  verified?: boolean;
};
export type Selections = Partial<Record<Usage, Selection>>;

function targetFamily(usage: Usage, preferred: string) {
  // Un override explícito de otra familia tampoco autoriza subir de gama.
  return preferred === registry[usage].model ? registry[usage].family
    : family(preferred) ?? /(?:^|-)(haiku|sonnet|opus)(?:-|$)/.exec(preferred)?.[1];
}

export function covers(usage: Usage, preferred: string, models: Model[]) {
  const target = targetFamily(usage, preferred);
  return models.some(m => m.id === preferred || (!!target && family(m.id) === target));
}

export function candidates(usage: Usage, preferred: string, models: Model[]) {
  const target = targetFamily(usage, preferred);
  if (!target) return [];
  return models.filter(m => family(m.id) === target && registry[usage].needs.every(cap => m[cap] !== false))
    // created_at del SDK, luego versión numérica e ID para desempatar fechas iguales o desconocidas.
    .sort((a, b) => b.released - a.released || b.id.localeCompare(a.id, "en", { numeric: true }) || b.id.localeCompare(a.id, "en"));
}

export function selectModel(usage: Usage, preferred: string, models: Model[], previous?: Selection) {
  const available = candidates(usage, preferred, models);
  const requested = models.find(m => m.id === preferred);
  // Un lanzamiento nunca desplaza un modelo vivo, ni siquiera un reemplazo.
  // Una ficha explícita incompatible no autoriza cambiar de modelo.
  const confirmed = covers(usage, preferred, models);
  // Sin confirmación (la lista no cubre la familia) se sigue usando lo último
  // elegido para este preferido: el reemplazo vigente, no el preferido retirado.
  const kept = previous?.preferred === preferred && previous.effective ? previous.effective : preferred;
  const effective = requested ?? (!confirmed ? unverified(kept) :
    (previous?.preferred === preferred && available.find(m => m.id === previous.effective)) || available[0] || null);
  const newer = effective && available[0] &&
    (available[0].canonical ?? available[0].id) !== (effective.canonical ?? effective.id) &&
    available.findIndex(m => m.id === effective.id) > 0
    ? available[0].id : null;
  return { effective, newer, available, confirmed };
}
