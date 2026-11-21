import { BiCashierInfo, BiRawSaleRecord, BiTimeRange } from '../sales-bi.types';

export const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const DAY_NAMES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

export function roundPercentage(part: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return Number(((part / total) * 100).toFixed(1));
}

export function formatLocalDateParts(date: Date): {
  dateKey: string;
  dd: string;
  mm: string;
} {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return { dateKey: `${yyyy}-${mm}-${dd}`, dd, mm };
}

export function resolveCashierBranch(
  sale: BiRawSaleRecord,
  userMap: Map<string, BiCashierInfo>,
): string {
  const cashierIdStr = sale.cashierId ? String(sale.cashierId) : '';
  return userMap.get(cashierIdStr)?.branch || 'LOCALES';
}

export function resolveBiStartDate(
  timeRange: BiTimeRange,
  now: Date = new Date(),
): Date | null {
  if (timeRange === 'today') {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  }
  if (timeRange === '7d') {
    const start = new Date(now.getTime() - 6 * MS_PER_DAY);
    start.setHours(0, 0, 0, 0);
    return start;
  }
  if (timeRange === '30d') {
    const start = new Date(now.getTime() - 29 * MS_PER_DAY);
    start.setHours(0, 0, 0, 0);
    return start;
  }
  return null;
}

export function filterSalesByBranch(
  rawSales: BiRawSaleRecord[],
  targetBranch: string,
  userMap: Map<string, BiCashierInfo>,
): BiRawSaleRecord[] {
  const normalizedBranch = targetBranch.toUpperCase();
  if (normalizedBranch === 'ALL') {
    return rawSales;
  }
  return rawSales.filter(
    (sale) => resolveCashierBranch(sale, userMap) === normalizedBranch,
  );
}
