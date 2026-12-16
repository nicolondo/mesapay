import type { DinerAuthReturnMarker } from "./dinerAuthFlow";

export function shouldRunAutoIdentify(
  marker: DinerAuthReturnMarker | null,
  activeOrderId: string | null | undefined,
): boolean {
  if (!marker?.autoIdentifyOrderId || !activeOrderId) return false;
  return marker.autoIdentifyOrderId === activeOrderId;
}