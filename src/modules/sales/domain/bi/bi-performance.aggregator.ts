import { centsToPesos, round2 } from '../../../../common/helpers/money.helper';
import {
  BiBranchBenchmark,
  BiCashierInfo,
  BiCrmInsights,
  BiRawSaleRecord,
  BiStaffPerformance,
  BiTopProductEntry,
} from '../sales-bi.types';
import { resolveCashierBranch, roundPercentage } from './bi-shared.utils';

export function computeTopProducts(
  completedSales: BiRawSaleRecord[],
  totalRevenuePesos: number,
  limit = 6,
): BiTopProductEntry[] {
  const productStatsMap = new Map<
    string,
    Omit<BiTopProductEntry, 'sharePercentage'>
  >();

  for (const sale of completedSales) {
    const items = Array.isArray(sale.items) ? sale.items : [];
    for (const item of items) {
      const sku = String(item.sku || 'SIN-SKU');
      const productId = item.productId ? String(item.productId) : sku;
      const linePesos = (item.lineSubtotalCents || 0) / 100;
      const qty = item.quantity || 0;

      const current = productStatsMap.get(sku) || {
        productId,
        sku,
        name: String(item.name || 'Producto'),
        unitsSold: 0,
        totalRevenuePesos: 0,
      };

      current.unitsSold += qty;
      current.totalRevenuePesos = round2(current.totalRevenuePesos + linePesos);
      productStatsMap.set(sku, current);
    }
  }

  return Array.from(productStatsMap.values())
    .sort((a, b) => b.totalRevenuePesos - a.totalRevenuePesos)
    .slice(0, limit)
    .map((product) => ({
      ...product,
      sharePercentage: roundPercentage(
        product.totalRevenuePesos,
        totalRevenuePesos,
      ),
    }));
}

export function computeBranchBenchmark(
  completedSales: BiRawSaleRecord[],
  userMap: Map<string, BiCashierInfo>,
  totalRevenuePesos: number,
): BiBranchBenchmark {
  let localesRev = 0;
  let localesTx = 0;
  let carrerasRev = 0;
  let carrerasTx = 0;

  for (const sale of completedSales) {
    const cashierBranch = resolveCashierBranch(sale, userMap);
    const salePesos = (sale.totalCents || 0) / 100;

    if (cashierBranch === 'CARRERAS') {
      carrerasRev += salePesos;
      carrerasTx += 1;
    } else {
      localesRev += salePesos;
      localesTx += 1;
    }
  }

  localesRev = round2(localesRev);
  carrerasRev = round2(carrerasRev);

  return {
    locales: {
      totalPesos: localesRev,
      transactions: localesTx,
      averageTicketPesos: localesTx > 0 ? round2(localesRev / localesTx) : 0,
      sharePercentage: roundPercentage(localesRev, totalRevenuePesos),
    },
    carreras: {
      totalPesos: carrerasRev,
      transactions: carrerasTx,
      averageTicketPesos: carrerasTx > 0 ? round2(carrerasRev / carrerasTx) : 0,
      sharePercentage: roundPercentage(carrerasRev, totalRevenuePesos),
    },
  };
}

export function computeStaffLeaderboard(
  completedSales: BiRawSaleRecord[],
  userMap: Map<string, BiCashierInfo>,
): BiStaffPerformance[] {
  const staffMap = new Map<
    string,
    {
      fullName: string;
      email: string;
      branch: string;
      totalSalesPesos: number;
      transactionsCount: number;
    }
  >();

  for (const sale of completedSales) {
    const cashierId = sale.cashierId ? String(sale.cashierId) : 'DESCONOCIDO';
    const cashierInfo = userMap.get(cashierId) || {
      fullName: sale.cashierSnapshot?.fullName || 'Vendedor',
      email: sale.cashierSnapshot?.email || '',
      branch: sale.cashierSnapshot?.branch || 'LOCALES',
    };

    const salePesos = (sale.totalCents || 0) / 100;
    const current = staffMap.get(cashierId) || {
      fullName: cashierInfo.fullName,
      email: cashierInfo.email,
      branch: cashierInfo.branch,
      totalSalesPesos: 0,
      transactionsCount: 0,
    };

    current.totalSalesPesos = round2(current.totalSalesPesos + salePesos);
    current.transactionsCount += 1;
    staffMap.set(cashierId, current);
  }

  return Array.from(staffMap.entries())
    .map(([cashierId, data]) => ({
      cashierId,
      fullName: data.fullName,
      email: data.email,
      branch: data.branch,
      totalSalesPesos: data.totalSalesPesos,
      transactionsCount: data.transactionsCount,
      averageTicketPesos:
        data.transactionsCount > 0
          ? round2(data.totalSalesPesos / data.transactionsCount)
          : 0,
    }))
    .sort((a, b) => b.totalSalesPesos - a.totalSalesPesos);
}

export function computeCrmInsights(
  completedSales: BiRawSaleRecord[],
): BiCrmInsights {
  const crmSales = completedSales.filter(
    (sale) =>
      Boolean(
        sale.discountPercentageApplied && sale.discountPercentageApplied > 0,
      ) ||
      Boolean(sale.discountCents && sale.discountCents > 0) ||
      Boolean(sale.customerId) ||
      Boolean(sale.customerSnapshot),
  );

  const totalTransactions = completedSales.length;
  const crmSalesCount = crmSales.length;
  const regularSalesCount = Math.max(0, totalTransactions - crmSalesCount);
  const crmAdoptionRate = roundPercentage(crmSalesCount, totalTransactions);

  const totalCrmDiscountCents = crmSales.reduce(
    (acc, sale) => acc + (sale.discountCents || 0),
    0,
  );

  return {
    regularSalesCount,
    crmSalesCount,
    crmAdoptionRate,
    totalCrmDiscountPesos: centsToPesos(totalCrmDiscountCents),
  };
}
