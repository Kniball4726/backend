import { centsToPesos, round2 } from '../../../../common/helpers/money.helper';
import {
  BiCashierInfo,
  BiDailyTrendPoint,
  BiPaymentMixEntry,
  BiRawSaleRecord,
  BiSummaryMetrics,
  BiTimeRange,
} from '../sales-bi.types';
import {
  DAY_NAMES,
  formatLocalDateParts,
  MS_PER_DAY,
  resolveCashierBranch,
  roundPercentage,
} from './bi-shared.utils';

export function computeBiSummary(
  completedSales: BiRawSaleRecord[],
  cancelledSales: BiRawSaleRecord[],
  totalExpensesPesos: number,
  digitalPaymentRatio = 0,
): BiSummaryMetrics {
  const totalRevenueCents = completedSales.reduce(
    (acc, sale) => acc + (sale.totalCents || 0),
    0,
  );
  const totalRevenuePesos = centsToPesos(totalRevenueCents);
  const totalTransactions = completedSales.length;
  const averageTicketPesos =
    totalTransactions > 0 ? round2(totalRevenuePesos / totalTransactions) : 0;

  const totalDiscountsCents = completedSales.reduce(
    (acc, sale) => acc + (sale.discountCents || 0),
    0,
  );
  const totalDiscountsPesos = centsToPesos(totalDiscountsCents);

  const totalItemsSold = completedSales.reduce((acc, sale) => {
    const items = Array.isArray(sale.items) ? sale.items : [];
    return (
      acc + items.reduce((itemAcc, item) => itemAcc + (item.quantity || 0), 0)
    );
  }, 0);

  const cancelledCount = cancelledSales.length;
  const cancelledRevenueCents = cancelledSales.reduce(
    (acc, sale) => acc + (sale.totalCents || 0),
    0,
  );
  const cancelledRevenuePesos = centsToPesos(cancelledRevenueCents);
  const operatingCashFlowPesos = round2(totalRevenuePesos - totalExpensesPesos);

  return {
    totalRevenuePesos,
    totalTransactions,
    averageTicketPesos,
    totalItemsSold,
    totalDiscountsPesos,
    cancelledCount,
    cancelledRevenuePesos,
    totalExpensesPesos,
    operatingCashFlowPesos,
    digitalPaymentRatio,
  };
}

export function computeDailyTrend(
  completedSales: BiRawSaleRecord[],
  userMap: Map<string, BiCashierInfo>,
  timeRange: BiTimeRange,
  startDate: Date | null,
  now: Date = new Date(),
): BiDailyTrendPoint[] {
  const dailyMap = new Map<string, Omit<BiDailyTrendPoint, 'date'>>();

  const daysCount =
    timeRange === 'today'
      ? 1
      : timeRange === '7d'
        ? 7
        : timeRange === '30d'
          ? 30
          : 14;
  const baseDate =
    startDate || new Date(now.getTime() - (daysCount - 1) * MS_PER_DAY);

  for (let i = 0; i < daysCount; i++) {
    const d = new Date(baseDate.getTime() + i * MS_PER_DAY);
    const { dateKey, dd, mm } = formatLocalDateParts(d);
    dailyMap.set(dateKey, {
      label: `${DAY_NAMES[d.getDay()]} ${dd}/${mm}`,
      totalPesos: 0,
      transactions: 0,
      localesPesos: 0,
      carrerasPesos: 0,
    });
  }

  for (const sale of completedSales) {
    const saleDate =
      sale.createdAt instanceof Date
        ? sale.createdAt
        : new Date(String(sale.createdAt));
    const { dateKey, dd, mm } = formatLocalDateParts(saleDate);

    const amountPesos = (sale.totalCents || 0) / 100;
    const cashierBranch = resolveCashierBranch(sale, userMap);

    const entry = dailyMap.get(dateKey) || {
      label: `${dd}/${mm}`,
      totalPesos: 0,
      transactions: 0,
      localesPesos: 0,
      carrerasPesos: 0,
    };

    entry.totalPesos = round2(entry.totalPesos + amountPesos);
    entry.transactions += 1;
    if (cashierBranch === 'CARRERAS') {
      entry.carrerasPesos = round2(entry.carrerasPesos + amountPesos);
    } else {
      entry.localesPesos = round2(entry.localesPesos + amountPesos);
    }
    dailyMap.set(dateKey, entry);
  }

  return Array.from(dailyMap.entries()).map(([date, data]) => ({
    date,
    ...data,
  }));
}

function classifyPaymentMethod(
  method?: string,
  reference?: string | null,
): { key: string; label: string; isDigital: boolean } {
  const refUpper = String(reference || '').toUpperCase();

  if (refUpper.startsWith('MP-') || refUpper.includes('MERCADO')) {
    return { key: 'MP_QR', label: 'QR Mercado Pago', isDigital: true };
  }
  if (refUpper.includes('SPORT') || refUpper.includes('GIMNASIO')) {
    return { key: 'SPORT_CLUB', label: 'QR Sport Club', isDigital: true };
  }
  if (
    method === 'CARD' ||
    refUpper.includes('TARJETA') ||
    refUpper.includes('POSNET')
  ) {
    return {
      key: 'TARJETA',
      label: 'Tarjeta Débito / Crédito',
      isDigital: true,
    };
  }
  if (method === 'CASH') {
    return { key: 'EFECTIVO', label: 'Efectivo', isDigital: false };
  }
  return { key: 'OTROS', label: 'Otros / Canjes', isDigital: false };
}

export function computePaymentMix(
  completedSales: BiRawSaleRecord[],
  totalRevenuePesos: number,
): { paymentMix: BiPaymentMixEntry[]; digitalPaymentRatio: number } {
  const methodMap = new Map<
    string,
    { label: string; totalPesos: number; count: number }
  >();
  let digitalRevenuePesos = 0;

  for (const sale of completedSales) {
    const payments = Array.isArray(sale.payments) ? sale.payments : [];
    for (const payment of payments) {
      const amountPesos = (payment.amountCents || 0) / 100;
      const classified = classifyPaymentMethod(
        payment.method,
        payment.reference,
      );

      if (classified.isDigital) {
        digitalRevenuePesos += amountPesos;
      }

      const current = methodMap.get(classified.key) || {
        label: classified.label,
        totalPesos: 0,
        count: 0,
      };
      current.totalPesos = round2(current.totalPesos + amountPesos);
      current.count += 1;
      methodMap.set(classified.key, current);
    }
  }

  const paymentMix = Array.from(methodMap.entries())
    .map(([method, data]) => ({
      method,
      label: data.label,
      totalPesos: data.totalPesos,
      count: data.count,
      percentage: roundPercentage(data.totalPesos, totalRevenuePesos),
    }))
    .sort((a, b) => b.totalPesos - a.totalPesos);

  const digitalPaymentRatio = roundPercentage(
    digitalRevenuePesos,
    totalRevenuePesos,
  );

  return { paymentMix, digitalPaymentRatio };
}
