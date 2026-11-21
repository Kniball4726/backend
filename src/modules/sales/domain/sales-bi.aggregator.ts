import {
  BiCashierInfo,
  BiRawSaleRecord,
  BiTimeRange,
  BusinessIntelligenceMetrics,
} from './sales-bi.types';
import {
  computeBranchBenchmark,
  computeCrmInsights,
  computeStaffLeaderboard,
  computeTopProducts,
} from './bi/bi-performance.aggregator';
import { filterSalesByBranch, resolveBiStartDate } from './bi/bi-shared.utils';
import {
  computeBiSummary,
  computeDailyTrend,
  computePaymentMix,
} from './bi/bi-summary-trend.aggregator';

export { filterSalesByBranch, resolveBiStartDate } from './bi/bi-shared.utils';
export {
  computeBiSummary,
  computeDailyTrend,
  computePaymentMix,
} from './bi/bi-summary-trend.aggregator';
export {
  computeBranchBenchmark,
  computeCrmInsights,
  computeStaffLeaderboard,
  computeTopProducts,
} from './bi/bi-performance.aggregator';

export function buildBusinessIntelligenceReport(params: {
  rawSales: BiRawSaleRecord[];
  userMap: Map<string, BiCashierInfo>;
  totalExpensesPesos: number;
  timeRange: BiTimeRange;
  targetBranch: string;
  startDate: Date | null;
  now?: Date;
}): BusinessIntelligenceMetrics {
  const {
    rawSales,
    userMap,
    totalExpensesPesos,
    timeRange,
    targetBranch,
    startDate,
    now = new Date(),
  } = params;

  const sales = filterSalesByBranch(rawSales, targetBranch, userMap);
  const completedSales = sales.filter((s) => s.status !== 'CANCELLED');
  const cancelledSales = sales.filter((s) => s.status === 'CANCELLED');

  const baseSummary = computeBiSummary(
    completedSales,
    cancelledSales,
    totalExpensesPesos,
  );
  const { paymentMix, digitalPaymentRatio } = computePaymentMix(
    completedSales,
    baseSummary.totalRevenuePesos,
  );

  return {
    timeRange,
    branch: targetBranch,
    generatedAt: new Date().toISOString(),
    summary: { ...baseSummary, digitalPaymentRatio },
    dailyTrend: computeDailyTrend(
      completedSales,
      userMap,
      timeRange,
      startDate,
      now,
    ),
    paymentMix,
    topProducts: computeTopProducts(
      completedSales,
      baseSummary.totalRevenuePesos,
    ),
    branchBenchmark: computeBranchBenchmark(
      completedSales,
      userMap,
      baseSummary.totalRevenuePesos,
    ),
    staffLeaderboard: computeStaffLeaderboard(completedSales, userMap),
    crmInsights: computeCrmInsights(completedSales),
  };
}
