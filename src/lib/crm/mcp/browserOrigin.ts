import {
  appOrigin,
  publicOrigin,
  type HeaderSource,
} from "@/lib/http/publicOrigin";

export function isConnectorHost(source: HeaderSource) {
  return (
    new URL(publicOrigin(source)).hostname === new URL(appOrigin()).hostname
  );
}

// Pin the host to the connector and compare the browser Origin to the full
// external request origin (including scheme and port) reported by the proxy.
export function isConnectorActionOrigin(headers: Pick<Headers, "get">) {
  return (
    isConnectorHost(headers) &&
    headers.get("origin") === new URL(publicOrigin(headers)).origin
  );
}
