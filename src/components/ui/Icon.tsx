import type { SVGProps } from "react";

export type IconName =
  | "overview"
  | "tables"
  | "kitchen"
  | "bar"
  | "serve"
  | "calendar"
  | "orders"
  | "deliveryBag"
  | "menu"
  | "business"
  | "settings"
  | "help"
  | "search"
  | "arrow"
  | "close"
  | "plus"
  | "store"
  | "groups"
  | "wallet"
  | "audit"
  | "user"
  | "chat"
  | "logout";
const paths: Record<IconName, React.ReactNode> = {
  overview: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <rect x="14" y="3" width="7" height="7" rx="1.5" />
      <rect x="3" y="14" width="7" height="7" rx="1.5" />
      <rect x="14" y="14" width="7" height="7" rx="1.5" />
    </>
  ),
  tables: (
    <>
      <rect x="4" y="7" width="16" height="10" rx="3" />
      <path d="M8 3h8M8 21h8M2 10v4m20-4v4" />
    </>
  ),
  kitchen: (
    <>
      <path d="M7 14a4 4 0 0 1-2-7 4 4 0 0 1 7-3 4 4 0 0 1 7 3 4 4 0 0 1-2 7v6H7zM7 16h10" />
    </>
  ),
  bar: (
    <>
      <path d="m4 3 8 10 8-10H4Zm8 10v8m-4 0h8M7 7h10" />
    </>
  ),
  serve: (
    <>
      <path d="M3 17h18M5 14a7 7 0 0 1 14 0H5Zm7-9V3M7 21h10" />
    </>
  ),
  calendar: (
    <>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M7 3v4m10-4v4M3 11h18m-14 4h3m4 0h3" />
    </>
  ),
  deliveryBag: (
    <>
      <path d="M5 8h14l1 13H4L5 8ZM8 9V6a4 4 0 0 1 8 0v3" />
      <path d="M9 14h6m-2-2 2 2-2 2" />
    </>
  ),
  orders: (
    <>
      <path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3Zm3 5h6m-6 4h6m-6 4h3" />
    </>
  ),
  menu: (
    <>
      <path d="M12 5v16M3 3l9 2 9-2v16l-9 2-9-2V3Z" />
    </>
  ),
  business: (
    <>
      <path d="M4 20h16M6 16v-5m6 5V7m6 9V3" />
    </>
  ),
  settings: (
    <>
      <path d="M4 7h16M4 17h16" />
      <circle cx="9" cy="7" r="3" />
      <circle cx="15" cy="17" r="3" />
    </>
  ),
  help: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9a2.5 2.5 0 0 1 5 0c0 2-2.5 2-2.5 4m0 3h.01" />
    </>
  ),
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="6.5" />
      <path d="m16 16 4 4" />
    </>
  ),
  arrow: <path d="M5 12h14m-5-5 5 5-5 5" />,
  close: <path d="m6 6 12 12M6 18 18 6" />,
  plus: <path d="M12 5v14M5 12h14" />,
  store: <><path d="M4 10v10h16V10M3 10l2-6h14l2 6M9 20v-6h6v6" /><path d="M3 10a3 3 0 0 0 6 0 3 3 0 0 0 6 0 3 3 0 0 0 6 0" /></>,
  groups: <><rect x="8" y="3" width="8" height="6" rx="1.5" /><rect x="2" y="16" width="7" height="5" rx="1.5" /><rect x="15" y="16" width="7" height="5" rx="1.5" /><path d="M12 9v4M5.5 16v-3h13v3" /></>,
  wallet: <><path d="M20 8V5H6a3 3 0 0 0 0 6h15v9H6a3 3 0 0 1-3-3V8" /><path d="M21 13h-5v5h5M17.5 15.5h.01" /></>,
  audit: <><rect x="5" y="3" width="14" height="18" rx="2" /><path d="M9 7h6M9 11h6m-6 4 2 2 4-4" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M5 21v-2a7 7 0 0 1 14 0v2" /></>,
  chat: <><path d="M4 20l1.4-4.2A8 8 0 1 1 8.6 19z" /><path d="M9 10h6M9 13h4" /></>,
  logout: <><path d="M9 4H4v16h5m0-8h12m-4-4 4 4-4 4" /></>,
};
export function Icon({
  name,
  ...props
}: SVGProps<SVGSVGElement> & { name: IconName }) {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {paths[name]}
    </svg>
  );
}
export function routeIcon(href: string): IconName {
  // Sin query: "/operator/contabilidad?tab=chart" → "contabilidad".
  const part = href.split("?")[0]?.split("/")[2] ?? "";
  return (
    (
      {
        "": "overview",
        tables: "tables",
        kitchen: "kitchen",
        rappi: "deliveryBag",
        bar: "bar",
        serve: "serve",
        reservas: "calendar",
        orders: "orders",
        clientes: "orders",
        payments: "business",
        facturas: "orders",
        menu: "menu",
        menus: "menu",
        settings: "settings",
        ayuda: "help",
        resumen: "overview",
        restaurants: "store",
        groups: "groups",
        wallet: "wallet",
        plans: "orders",
        audit: "audit",
        configuracion: "settings",
        cuenta: "user",
      } as Record<string, IconName>
    )[part] ?? "business"
  );
}
