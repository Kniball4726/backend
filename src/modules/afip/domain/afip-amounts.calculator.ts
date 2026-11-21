import { AFIP_CBTE_TIPO, AFIP_DOC_TIPO } from '../afip.constants';

export interface AfipAlicIva {
  id: number; // 3=0%, 4=10.5%, 5=21%, 6=27%, 8=5%, 9=2.5%
  baseImp: number;
  importe: number;
}

export interface AfipAmountsBreakdown {
  impTotal: number;
  impTotConc: number;
  impNeto: number;
  impOpEx: number;
  impTrib: number;
  impIva: number;
  ivaItems: AfipAlicIva[];
}

const BASIS_POINTS_TO_AFIP_IVA: Record<number, { id: number; rate: number }> = {
  0: { id: 3, rate: 0 },
  250: { id: 9, rate: 0.025 },
  500: { id: 8, rate: 0.05 },
  1050: { id: 4, rate: 0.105 },
  2100: { id: 5, rate: 0.21 },
  2700: { id: 6, rate: 0.27 },
};

const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Calcula los importes exigidos por AFIP WSFEv1 (FECAESolicitar) en pesos (2 decimales),
 * manteniendo consistencia matemática estricta:
 *   ImpTotal = ImpNeto + ImpTotConc + ImpOpEx + ImpTrib + ImpIVA
 */
export function calculateAfipAmounts(params: {
  totalCents: number;
  taxCents: number;
  cbteTipo: number;
  items?: Array<{
    taxRateBasisPoints?: number;
    lineSubtotalCents?: number;
  }>;
}): AfipAmountsBreakdown {
  const impTotal = round2(Math.max(0, params.totalCents) / 100);
  const taxCents = Math.max(0, params.taxCents);

  // Comprobantes tipo C (Monotributista: 11 Factura C, 12 ND C, 13 NC C) no discriminan IVA
  const isTypeC =
    params.cbteTipo === AFIP_CBTE_TIPO.FACTURA_C ||
    params.cbteTipo === AFIP_CBTE_TIPO.NOTA_DEBITO_C ||
    params.cbteTipo === AFIP_CBTE_TIPO.NOTA_CREDITO_C;

  if (isTypeC) {
    return {
      impTotal,
      impTotConc: 0,
      impNeto: impTotal,
      impOpEx: 0,
      impTrib: 0,
      impIva: 0,
      ivaItems: [],
    };
  }

  // Factura A/B sin impuesto discriminado en catálogo -> IVA 0% (Id 3)
  if (taxCents === 0) {
    return {
      impTotal,
      impTotConc: 0,
      impNeto: impTotal,
      impOpEx: 0,
      impTrib: 0,
      impIva: 0,
      ivaItems: impTotal > 0 ? [{ id: 3, baseImp: impTotal, importe: 0 }] : [],
    };
  }

  const impIva = round2(taxCents / 100);
  const impNetoRaw = round2(Math.max(0, impTotal - impIva));
  const items = params.items ?? [];

  // Verificar si todos los ítems tienen una alícuota oficial AFIP
  const allOfficialRates =
    items.length > 0 &&
    items.every(
      (i) =>
        typeof i.taxRateBasisPoints === 'number' &&
        BASIS_POINTS_TO_AFIP_IVA[i.taxRateBasisPoints] !== undefined,
    );

  if (allOfficialRates) {
    const subtotalSum = items.reduce(
      (sum, i) => sum + Math.max(0, i.lineSubtotalCents ?? 0),
      0,
    );
    if (subtotalSum > 0) {
      const grouped = new Map<number, { baseCents: number; ivaCents: number }>();
      const netCentsTotal = Math.max(0, params.totalCents - taxCents);

      for (const item of items) {
        const bp = item.taxRateBasisPoints ?? 0;
        const ivaInfo = BASIS_POINTS_TO_AFIP_IVA[bp];
        const share = Math.max(0, item.lineSubtotalCents ?? 0) / subtotalSum;
        const baseCents = Math.round(netCentsTotal * share);
        const ivaCents = bp === 0 ? 0 : Math.round(baseCents * ivaInfo.rate);
        const curr = grouped.get(ivaInfo.id) ?? { baseCents: 0, ivaCents: 0 };
        curr.baseCents += baseCents;
        curr.ivaCents += ivaCents;
        grouped.set(ivaInfo.id, curr);
      }

      const ivaItems: AfipAlicIva[] = Array.from(grouped.entries()).map(
        ([id, v]) => ({
          id,
          baseImp: round2(v.baseCents / 100),
          importe: round2(v.ivaCents / 100),
        }),
      );

      // Ajustar diferencia de redondeo de centavos sobre el ítem principal para que cuadre exacto
      const sumBase = round2(ivaItems.reduce((s, a) => s + a.baseImp, 0));
      const sumIva = round2(ivaItems.reduce((s, a) => s + a.importe, 0));
      const target = ivaItems[ivaItems.length - 1];
      if (target) {
        target.baseImp = round2(target.baseImp + (impNetoRaw - sumBase));
        target.importe = round2(target.importe + (impIva - sumIva));
      }

      return {
        impTotal,
        impTotConc: 0,
        impNeto: impNetoRaw,
        impOpEx: 0,
        impTrib: 0,
        impIva,
        ivaItems,
      };
    }
  }

  // Fallback para tasas no estándar (ej. 16% heredado): descomponer en neto gravado al 21% + IVA 21%
  const net21 = round2(impTotal / 1.21);
  const iva21 = round2(impTotal - net21);
  return {
    impTotal,
    impTotConc: 0,
    impNeto: net21,
    impOpEx: 0,
    impTrib: 0,
    impIva: iva21,
    ivaItems: [{ id: 5, baseImp: net21, importe: iva21 }],
  };
}

/**
 * Resuelve el código CondicionIVAReceptorId exigido por WSFEv1 (RG AFIP/ARCA 5616).
 */
export function resolveCondicionIvaReceptorId(params: {
  cbteTipo: number;
  docTipo: number;
  condicionIva?: string | null;
}): number {
  const cond = (params.condicionIva || '').toUpperCase().trim();
  if (cond.includes('INSCRIPTO') || cond.includes('RESPONSABLE INSC')) return 1;
  if (cond.includes('EXENTO')) return 4;
  if (cond.includes('MONOTRIBUT')) return 6;
  if (cond.includes('CONSUMIDOR')) return 5;

  if (
    params.cbteTipo === AFIP_CBTE_TIPO.FACTURA_A ||
    params.cbteTipo === AFIP_CBTE_TIPO.NOTA_DEBITO_A ||
    params.cbteTipo === AFIP_CBTE_TIPO.NOTA_CREDITO_A
  ) {
    return 1; // IVA Responsable Inscripto
  }
  if (params.docTipo === AFIP_DOC_TIPO.CUIT) {
    return 6; // Responsable Monotributo por defecto si entrega CUIT en B/C
  }
  return 5; // Consumidor Final
}
