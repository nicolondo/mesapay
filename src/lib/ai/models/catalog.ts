import type { ModelInfo } from "@anthropic-ai/sdk/resources/models";
import defaults from "./defaults.json";

const general = { family: "haiku", env: "ANTHROPIC_MODEL", model: defaults.general, needs: [] } as const;
export const registry = {
  insights: { family: "sonnet", env: "ANTHROPIC_INSIGHTS_MODEL", model: defaults.insights, needs: [] },
  documents: { ...general, needs: ["image_input", "pdf_input"] },
  translation: general,
  chart: general,
  menu: general,
  whatsapp: { family: "opus", env: "WHATSAPP_AGENT_MODEL", model: defaults.whatsapp, needs: ["structured_outputs"] },
  judge: { family: "haiku", env: "WHATSAPP_JUDGE_MODEL", model: defaults.judge, needs: ["structured_outputs"] },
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
  image_input: boolean;
  pdf_input: boolean;
  structured_outputs: boolean;
};

export function describeModel(info: ModelInfo): Model {
  const c = info.capabilities;
  return {
    id: info.id, released: Date.parse(info.created_at) || 0,
    maxTokens: info.max_tokens && info.max_tokens > 0 ? info.max_tokens : null,
    efforts: efforts.filter(level => c?.effort?.supported && c.effort[level]?.supported),
    image_input: c?.image_input?.supported === true,
    pdf_input: c?.pdf_input?.supported === true,
    structured_outputs: c?.structured_outputs?.supported === true,
  };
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

export type Selection = { preferred: string; effective: string | null; changedAt: string };
export type Selections = Partial<Record<Usage, Selection>>;

export function candidates(usage: Usage, preferred: string, models: Model[]) {
  // Un override explícito de otra familia tampoco autoriza subir de gama.
  const target = preferred === registry[usage].model ? registry[usage].family
    : family(preferred) ?? /(?:^|-)(haiku|sonnet|opus)(?:-|$)/.exec(preferred)?.[1];
  if (!target) return [];
  return models.filter(m => family(m.id) === target && registry[usage].needs.every(cap => m[cap]))
    // created_at del SDK, luego versión numérica e ID para desempatar fechas iguales o desconocidas.
    .sort((a, b) => b.released - a.released || b.id.localeCompare(a.id, "en", { numeric: true }) || b.id.localeCompare(a.id, "en"));
}

export function selectModel(usage: Usage, preferred: string, models: Model[], previous?: Selection) {
  const available = candidates(usage, preferred, models);
  const requested = models.find(m => m.id === preferred);
  // Un lanzamiento nunca desplaza un modelo vivo, ni siquiera un reemplazo.
  // Una ficha explícita incompatible no autoriza cambiar de modelo.
  const effective = requested
    ? (registry[usage].needs.every(cap => requested[cap]) ? requested : null)
    : (previous?.preferred === preferred && available.find(m => m.id === previous.effective)) || available[0] || null;
  const newer = effective && available[0] &&
    (available[0].canonical ?? available[0].id) !== (effective.canonical ?? effective.id) &&
    available.findIndex(m => m.id === effective.id) > 0
    ? available[0].id : null;
  return { effective, newer, available };
}
