// Decisiones de plataforma, independientes del módulo y de su estado actual.
// Cambiarlas exige definir primero base fiscal, conciliación y cuenta contable.
export const RAPPI_POLICY = {
  salesAnalysis: true, // sólo gestión, producto con toppings menos aporte del comercio
  invoice: false,
  journal: false,
  shift: false,
  summary: false,
  taxes: false,
};

export const shiftOrders = RAPPI_POLICY.shift ? {} : { isRappi: false };
export const summaryOrders = RAPPI_POLICY.summary ? {} : { isRappi: false };
export const accountingOrders = RAPPI_POLICY.journal ? {} : { isRappi: false };
export const taxOrdersFilter = RAPPI_POLICY.taxes ? {} : { isRappi: false };
export const accountingStock = RAPPI_POLICY.journal ? {} : {
  OR: [{ orderId: null }, { order: { isRappi: false } }],
};
