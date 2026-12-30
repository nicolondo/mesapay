import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import i18next from "eslint-plugin-i18next";

/**
 * GUARDARRAÍL i18n — el que evita la regresión.
 *
 * `i18next/no-literal-string` (modo jsx-text-only) ROMPE el lint si hay
 * texto literal dentro de JSX, p. ej. `<button>Pagar</button>`. La idea:
 * todo string a la vista debe pasar por `t("clave")` y vivir en
 * messages/{es,en,pt}.json.
 *
 * Está activo SÓLO en archivos ya migrados (lista MIGRATED). Los ~1.200
 * strings legacy todavía en español NO rompen el build. A medida que se
 * migra un archivo/carpeta, se agrega su glob acá y queda blindado para
 * que nadie reintroduzca español suelto. La meta de largo plazo es que
 * MIGRATED cubra `src/**` entero.
 */
const MIGRATED = [
  // POS de mostrador: la configuración de Caja y los helpers de ubicación
  // de una cuenta nacieron trilingües, quedan blindados de una.
  "src/app/operator/settings/caja/**/*.{ts,tsx}",
  "src/lib/pos/**/*.{ts,tsx}",
  "src/app/operator/caja/**/*.{ts,tsx}",
  "src/lib/orders/orderPlace.ts",
  "src/lib/orders/moveItems.ts",
  "src/app/api/operator/order-items/move/route.ts",
  "src/lib/orders/openOrderPlace.ts",
  "src/lib/print/ticketDestination.ts",
  "src/lib/reports/closeOfDayPlace.ts",
  "src/lib/orders/customerName.ts",
  "src/lib/orders/customerNameSchema.ts",
  "src/lib/pos/posTableKind.ts",
  "src/app/admin/configuracion/CrmConnectors.tsx",
  "src/app/crm-connector/**/*.tsx",
  "src/app/admin/ayuda/**/*.tsx",
  // Panel de WhatsApp de la plataforma: nació trilingüe.
  "src/app/admin/whatsapp/**/*.{ts,tsx}",
  "src/app/admin/not-found.tsx",
  "src/app/api/admin/whatsapp/**/*.ts",
  "src/lib/whatsapp/panel/**/*.ts",
  "src/components/WalletPendingBalance.tsx",
  "src/components/WalletTrackingPanel.tsx",
  "src/components/walletTracking/**/*.{ts,tsx}",
  "src/components/WalletIncomingActivity.tsx",
  "src/app/admin/wallet/**/*.{ts,tsx}",
  // Reportes contables: nacieron trilingües, quedan blindados de una.
  "src/app/operator/reportes/**/*.{ts,tsx}",
  // Control «Exportar» (Excel / PDF) de contabilidad: nació trilingüe.
  "src/components/export/**/*.{ts,tsx}",
  // Análisis de ventas y los gráficos reutilizables: nacieron trilingües.
  "src/app/operator/reports/ventas/**/*.{ts,tsx}",
  "src/components/charts/**/*.{ts,tsx}",
  "src/components/table/**/*.{ts,tsx}",
  "src/components/InventoryTrackingField.tsx",
  // Eliminar insumos (diálogo, pie de la ficha y eliminación masiva):
  // nacieron trilingües, quedan blindados.
  "src/components/IngredientDeleteDialog.tsx",
  "src/app/operator/settings/insumos/IngredientDeletePanel.tsx",
  "src/app/operator/settings/insumos/BulkDeleteIngredientsDialog.tsx",
  "src/components/ShiftConsumptionTax.tsx",
  "src/components/TipReturns.tsx",
  "src/components/billingCustomers/**/*.{ts,tsx}",
  // Aviso «Revisar» de la cuenta y origen del descuento: nacieron trilingües.
  "src/components/orderReview/**/*.{ts,tsx}",
  "src/components/suppliers/DuplicateDocumentAlert.tsx",
  "src/app/operator/compras/ComprasList.tsx",
  "src/app/operator/compras/chips.tsx",
  "src/app/operator/compras/page.tsx",
  // Clientes (facturación + comensales registrados, y la ficha del
  // comensal): migrados enteros con el rediseño de la lista, quedan blindados.
  "src/app/operator/clientes/**/*.{ts,tsx}",
  "src/app/admin/configuracion/MenuAiCard.tsx",
  "src/app/operator/menu/DescriptionAi.tsx",
  "src/i18n/**/*.{ts,tsx}",
  "src/app/t/\\[slug\\]/pay/\\[orderId\\]/pending/*.{ts,tsx}",
  // Pedidos del operador (lista, detalle y acciones de la factura):
  // migrados enteros, quedan blindados.
  "src/app/operator/orders/**/*.{ts,tsx}",
  // Formulario de gastos (impuestos, retenciones y alta rápida de
  // proveedor): nació trilingüe, queda blindado.
  "src/app/operator/contabilidad/ExpenseSheet.tsx",
  "src/app/operator/contabilidad/PracticedRetentions.tsx",
  "src/components/LocaleSwitcher.tsx",
  "src/components/BrowserPrintStatus.tsx",
  // Botón "Imprimir" del staff (por el agente, el navegador de respaldo).
  // Nació trilingüe, queda blindado.
  "src/components/print/**/*.{ts,tsx}",
  "src/components/SalesTaxConfigEditor.tsx",
  // Documento soporte DIAN (panel de gastos/compras, configuración y
  // representación gráfica): nació trilingüe, queda blindado.
  "src/components/supportDocument/**/*.{ts,tsx}",
  "src/app/operator/settings/facturacion-dian/SupportDocumentSettings.tsx",
  "src/app/operator/documento-soporte/**/*.{ts,tsx}",
  // Cuentas de comensal: nacieron trilingües, quedan blindadas de una.
  "src/app/signin/page.tsx",
  "src/app/signup/page.tsx",
  // Documentos legales públicos (/privacidad, /terminos): nacieron trilingües.
  "src/app/privacidad/**/*.{ts,tsx}",
  "src/app/terminos/**/*.{ts,tsx}",
  "src/components/legal/**/*.{ts,tsx}",
  // Landing pública (mesapay.co): migrada entera al namespace `landing`.
  "src/app/page.tsx",
  "src/components/landing/**/*.{ts,tsx}",
  // Estudio público de competencia (/comparativa): nació trilingüe. Las
  // cifras y la evidencia salen de src/content/competencia/estudio.json, no
  // de los catálogos; la interfaz va por el namespace `comparativa`.
  "src/app/comparativa/**/*.{ts,tsx}",
  "src/components/comparativa/**/*.{ts,tsx}",
  "src/content/competencia/**/*.{ts,tsx}",
  "src/app/cuenta/**/*.{ts,tsx}",
  "src/app/me/**/*.{ts,tsx}",
  // Cuenta del comensal DENTRO del comercio (login, registro, enlace
  // mágico, "mi cuenta"). Nació trilingüe, queda blindada de una.
  "src/app/t/\\[slug\\]/cuenta/**/*.{ts,tsx}",
  "src/app/nicolas/**/*.{ts,tsx}",
  // OJO: los corchetes de las rutas dinámicas de Next ([slug]) son clases
  // de caracteres en glob — hay que escaparlos (\\[ \\]) o la regla no
  // aplica a esos archivos.
  "src/app/r/\\[slug\\]/page.tsx",
  "src/app/r/\\[slug\\]/ReservarClient.tsx",
  "src/app/r/\\[slug\\]/reserva/\\[code\\]/**/*.{ts,tsx}",
  "src/app/t/\\[slug\\]/menu/page.tsx",
  "src/app/t/\\[slug\\]/menu/MenuClient.tsx",
  // Aviso «¡Agregado!» del carrito: nació trilingüe, queda blindado.
  "src/app/t/\\[slug\\]/menu/CartAddedHint.tsx",
  "src/app/t/\\[slug\\]/menu/cartHint.ts",
  "src/app/t/\\[slug\\]/page.tsx",
  "src/app/t/\\[slug\\]/order/\\[orderId\\]/*.{ts,tsx}",
  // Pantalla de "el cobro lo hace el administrador" del mesero. El resto
  // de /mesero/ sigue sin migrar, por eso el glob es al archivo suelto.
  "src/app/mesero/cobrar/\\[orderId\\]/ChargeLockedByAdmin.tsx",
  // "Cobro realizado" del mesero y el pedido de factura (genérica con correo
  // opcional / personalizada) que comparten el checkout y la pantalla de
  // "listo": migrados enteros, quedan blindados.
  "src/app/mesero/cobrar/\\[orderId\\]/done/*.{ts,tsx}",
  "src/components/invoice/**/*.{ts,tsx}",
  "src/app/mesero/yo/MisComisionesClient.tsx",
  "src/app/t/\\[slug\\]/pay/\\[orderId\\]/PayClient.tsx",
  // Previsualización de la propina del estado del pedido: migrada entera.
  "src/app/t/\\[slug\\]/order/\\[orderId\\]/TipPreview.tsx",
  "src/app/t/\\[slug\\]/pay/\\[orderId\\]/ApplePayButton.tsx",
  "src/app/t/\\[slug\\]/pay/\\[orderId\\]/cash/*.{ts,tsx}",
  "src/app/t/\\[slug\\]/pay/\\[orderId\\]/terminal/*.{ts,tsx}",
  "src/app/t/\\[slug\\]/pay/\\[orderId\\]/3ds-return/*.{ts,tsx}",
  "src/app/t/\\[slug\\]/pay/\\[orderId\\]/pse-return/*.{ts,tsx}",
  "src/app/t/\\[slug\\]/pay/\\[orderId\\]/done/*.{ts,tsx}",
  // Bre-B (QR de pago inmediato): nació trilingüe, queda blindado.
  "src/components/payments/BreBSheet.tsx",
  "src/components/payments/BreBPendingCard.tsx",
  "src/app/t/bre-b-mock/**/*.{ts,tsx}",
  "src/app/admin/restaurants/\\[id\\]/pagos/AdminBreBConfig.tsx",
  "src/app/p/\\[slug\\]/page.tsx",
  "src/app/p/\\[slug\\]/\\[orderId\\]/status/*.{ts,tsx}",
  "src/app/factura/\\[id\\]/page.tsx",
  "src/app/factura/\\[id\\]/PrintButton.tsx",
  "src/app/operator/layout.tsx",
  "src/app/operator/OperatorMobileMenu.tsx",
  // Aviso del tope de un cargo o servicio: nació trilingüe.
  "src/app/operator/tables/FreeLineLimitNotice.tsx",
  "src/app/operator/OperatorCockpit.tsx",
  "src/app/operator/GroupSwitcher.tsx",
  "src/components/ImpersonationBar.tsx",
  "src/components/MembershipBanner.tsx",
  "src/app/operator/BillRequestAlert.tsx",
  "src/app/operator/TerminalHealthBanner.tsx",
  "src/app/operator/page.tsx",
  "src/app/operator/ratings/**/*.{ts,tsx}",
  "src/app/operator/facturas/**/*.{ts,tsx}",
  "src/app/operator/wallet/**/*.{ts,tsx}",
  "src/app/operator/print/\\[station\\]/**/*.{ts,tsx}",
  // Configuración → Impresoras de red. Nació trilingüe, queda blindada.
  "src/app/operator/settings/impresoras/**/*.{ts,tsx}",
  "src/app/admin/RappiSettings.tsx",
  "src/app/operator/rappi/**/*.{ts,tsx}",
  "src/app/operator/kitchen/RappiCancellations.tsx",
  "src/app/operator/kitchen/page.tsx",
  "src/app/operator/kitchen/KitchenBoard.tsx",
  "src/app/operator/kitchen/NewOrderChime.tsx",
  "src/app/operator/kitchen/ServeAllControl.tsx",
  "src/app/operator/bar/page.tsx",
  "src/app/operator/serve/page.tsx",
  "src/app/operator/serve/ServeBoard.tsx",
  "src/app/operator/payments/page.tsx",
  "src/app/operator/orders/page.tsx",
  "src/app/operator/orders/\\[id\\]/page.tsx",
  "src/app/operator/reservas/page.tsx",
  "src/app/operator/reservas/ReservasBoard.tsx",
  "src/app/operator/tables/**/*.{ts,tsx}",
  "src/app/operator/inventario/**/*.{ts,tsx}",
  "src/app/operator/compras/**/*.{ts,tsx}",
  "src/app/operator/recetas/**/*.{ts,tsx}",
  "src/app/operator/contabilidad/**/*.{ts,tsx}",
  "src/app/operator/produccion/**/*.{ts,tsx}",
  "src/app/operator/horarios/**/*.{ts,tsx}",
  "src/app/operator/settings/page.tsx",
  "src/app/operator/settings/salon/**/*.{ts,tsx}",
  // Dibujo del plano del salón (editor, comensal y Salón): nació trilingüe.
  "src/components/floorplan/**/*.{ts,tsx}",
  // Desplegable «Platos cancelados» (ficha de la mesa e historial): nació trilingüe.
  "src/components/orders/**/*.{ts,tsx}",
  // Acciones compartidas de la cabecera del personal («Salir»): nacieron
  // trilingües, quedan blindadas.
  "src/components/staff/**/*.{ts,tsx}",
  "src/app/operator/settings/estaciones/**/*.{ts,tsx}",
  "src/app/operator/settings/reservas/**/*.{ts,tsx}",
  "src/app/operator/settings/etiquetas/**/*.{ts,tsx}",
  "src/app/operator/settings/insumos/**/*.{ts,tsx}",
  "src/app/operator/settings/proveedores/**/*.{ts,tsx}",
  "src/app/operator/settings/meseros/**/*.{ts,tsx}",
  "src/app/operator/settings/mesas/**/*.{ts,tsx}",
  "src/app/operator/settings/datafonos/**/*.{ts,tsx}",
  "src/app/operator/settings/staff-policies/**/*.{ts,tsx}",
  "src/app/operator/settings/usuarios/**/*.{ts,tsx}",
  "src/app/operator/settings/suscripcion/**/*.{ts,tsx}",
  "src/app/operator/settings/identidad/**/*.{ts,tsx}",
  "src/app/operator/settings/pagos/**/*.{ts,tsx}",
  "src/app/operator/settings/facturacion-dian/**/*.{ts,tsx}",
  "src/app/operator/settings/impuestos/**/*.{ts,tsx}",
  // Copias de seguridad del comercio. Nació trilingüe, queda blindada.
  "src/app/operator/settings/backups/**/*.{ts,tsx}",
  // Bonos empresariales (módulo `vouchers`) + link de pago público.
  // Nacieron trilingües, quedan blindados de una.
  "src/app/operator/settings/bonos/**/*.{ts,tsx}",
  "src/app/operator/bonos/**/*.{ts,tsx}",
  "src/app/r/\\[slug\\]/pago/**/*.{ts,tsx}",
  "src/app/operator/menu/page.tsx",
  "src/app/operator/menu/MenuEditor.tsx",
  "src/app/operator/menu/import/**/*.{ts,tsx}",
  "src/app/operator/menus/**/*.{ts,tsx}",
  // Pulso (asistente de BI) con su historial de conversaciones. Nació
  // trilingüe, queda blindado.
  "src/app/operator/insights/**/*.{ts,tsx}",
  "src/app/operator/reports/**/*.{ts,tsx}",
  "src/app/operator/shifts/page.tsx",
  "src/app/operator/shifts/\\[id\\]/**/*.{ts,tsx}",
  "src/app/admin/layout.tsx",
  "src/app/admin/AdminShell.tsx",
  "src/app/admin/UnconfirmedDebitBadge.tsx",
  "src/app/admin/resumen/page.tsx",
  "src/app/admin/page.tsx",
  "src/app/admin/KushkiModeSwitcher.tsx",
  "src/app/admin/KushkiBillingKeysCard.tsx",
  "src/app/admin/configuracion/**/*.{ts,tsx}",
  "src/app/admin/configuracion/modelos/**/*.{ts,tsx}",
  "src/app/api/admin/ai-models/**/*.ts",
  "src/app/admin/CrmCountriesCard.tsx",
  "src/app/admin/audit/**/*.{ts,tsx}",
  "src/app/admin/restaurants/page.tsx",
  "src/app/admin/restaurants/new/**/*.{ts,tsx}",
  "src/app/admin/restaurants/\\[id\\]/page.tsx",
  "src/app/admin/restaurants/\\[id\\]/RestaurantNameEditor.tsx",
  "src/app/admin/restaurants/\\[id\\]/UsersPanel.tsx",
  "src/app/admin/restaurants/\\[id\\]/GroupAssignPanel.tsx",
  "src/app/admin/restaurants/\\[id\\]/PaymentMethodsPanel.tsx",
  "src/app/admin/restaurants/\\[id\\]/BillingPanel.tsx",
  "src/app/admin/restaurants/\\[id\\]/AdminAiConfig.tsx",
  "src/app/admin/restaurants/\\[id\\]/DangerZonePanel.tsx",
  "src/app/admin/restaurants/\\[id\\]/DeleteRestaurantPanel.tsx",
  "src/app/admin/restaurants/\\[id\\]/DianRecoveryPanel.tsx",
  "src/app/admin/restaurants/eliminados/**/*.{ts,tsx}",
  "src/components/CashBox.tsx",
  // Pedido de factura del comensal (checkout + pantalla de "listo"). Nació
  // trilingüe cuando se extrajo de done/InvoiceRequestPanel.
  "src/components/invoice/**/*.{ts,tsx}",
  // Avisos de pagos pendientes y confirmación de efectivo (ficha de la
  // mesa, cobro del staff y Salón): nacieron trilingües.
  "src/components/payments/**/*.{ts,tsx}",
  // "Emitir y enviar factura" de la factura manual (ficha en Mesas, ficha
  // de la orden, fila de Órdenes): nació trilingüe.
  "src/components/manualInvoice/**/*.{ts,tsx}",
  // Facturas manuales (su casa, fuera de Mesas): nació trilingüe.
  "src/app/operator/facturas-manuales/**/*.{ts,tsx}",
  // Autocompletado de municipio DANE: nació trilingüe, queda blindado.
  "src/components/MunicipioAutocomplete.tsx",
  // Autocompletado de proveedor: nació trilingüe, queda blindado.
  "src/components/suppliers/**/*.{ts,tsx}",
  "src/components/accounts/**/*.{ts,tsx}",
  "src/components/AddressAutocomplete.tsx",
  "src/components/WelcomeResend.tsx",
  "src/app/restablecer/**/*.{ts,tsx}",
  "src/app/admin/restaurants/\\[id\\]/pagos/**/*.{ts,tsx}",
  "src/app/admin/plans/**/*.{ts,tsx}",
  "src/app/admin/groups/**/*.{ts,tsx}",
  "src/app/group/**/*.{ts,tsx}",
  "src/app/terminal/**/*.{ts,tsx}",
  "src/app/comercial/**/*.{ts,tsx}",
  "src/app/admin/comisiones/**/*.{ts,tsx}",
  "src/app/admin/restaurants/\\[id\\]/AdminSalesRep.tsx",
  // Cambiar mi contraseña (admin) y "olvidé mi contraseña": nacieron trilingües.
  "src/app/admin/cuenta/**/*.{ts,tsx}",
  "src/components/account/**/*.{ts,tsx}",
  "src/app/signin/olvide/**/*.{ts,tsx}",
  // Centro de ayuda (operador y mesero), su buscador y su contenido. Nació
  // trilingüe: la interfaz va por `help` y los artículos viven en
  // src/content/help/{es,en,pt}.
  "src/app/operator/ayuda/**/*.{ts,tsx}",
  "src/app/mesero/ayuda/**/*.{ts,tsx}",
  "src/components/help/**/*.{ts,tsx}",
  "src/lib/help/**/*.{ts,tsx}",
  "src/content/help/**/*.{ts,tsx}",
  // CRM comercial: guía de instalación de la PWA "MP CRM". Nació trilingüe.
  "src/app/comercial/InstallCrmApp.tsx",
];

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: MIGRATED,
    plugins: { i18next },
    rules: {
      "i18next/no-literal-string": [
        "error",
        {
          mode: "jsx-text-only",
          "should-validate-template": true,
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".claude/**",
    ".agents/**",
    ".codex/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Design handoff bundle (claude.ai/design prototype) — NOT imported by the
    // app, never shipped. Linting it floods `npm run lint` with ~150 false
    // positives (undefined mockup components, etc.) and drowns real signal.
    "reference/**",
    // Playwright crawler/specs are tooling, not app code.
    "e2e/**",
  ]),
]);

export default eslintConfig;
