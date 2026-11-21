export type BiTimeRange = 'today' | '7d' | '30d' | 'all';

export interface BiCashierInfo {
  fullName: string;
  email: string;
  branch: string;
}

export interface BiRawSaleItem {
  productId?: unknown;
  sku?: string;
  name?: string;
  quantity?: number;
  lineSubtotalCents?: number;
}

export interface BiRawSalePayment {
  method?: string;
  amountCents?: number;
  reference?: string | null;
}

export interface BiRawSaleRecord {
  status?: string;
  cashierId?: unknown;
  cashierSnapshot?: {
    fullName?: string;
    email?: string;
    branch?: string;
  } | null;
  createdAt?: Date | string;
  totalCents?: number;
  discountCents?: number;
  discountPercentageApplied?: number;
  customerId?: unknown;
  customerSnapshot?: unknown;
  items?: BiRawSaleItem[];
  payments?: BiRawSalePayment[];
}

export interface BiSummaryMetrics {
  totalRevenuePesos: number;
  totalTransactions: number;
  averageTicketPesos: number;
  totalItemsSold: number;
  totalDiscountsPesos: number;
  cancelledCount: number;
  cancelledRevenuePesos: number;
  totalExpensesPesos: number;
  operatingCashFlowPesos: number;
  digitalPaymentRatio: number;
}

export interface BiDailyTrendPoint {
  date: string;
  label: string;
  totalPesos: number;
  transactions: number;
  localesPesos: number;
  carrerasPesos: number;
}

export interface BiPaymentMixEntry {
  method: string;
  label: string;
  totalPesos: number;
  count: number;
  percentage: number;
}

export interface BiTopProductEntry {
  productId: string;
  sku: string;
  name: string;
  unitsSold: number;
  totalRevenuePesos: number;
  sharePercentage: number;
}

export interface BiBranchStats {
  totalPesos: number;
  transactions: number;
  averageTicketPesos: number;
  sharePercentage: number;
}

export interface BiBranchBenchmark {
  locales: BiBranchStats;
  carreras: BiBranchStats;
}

export interface BiStaffPerformance {
  cashierId: string;
  fullName: string;
  email: string;
  branch: string;
  totalSalesPesos: number;
  transactionsCount: number;
  averageTicketPesos: number;
}

export interface BiCrmInsights {
  regularSalesCount: number;
  crmSalesCount: number;
  crmAdoptionRate: number;
  totalCrmDiscountPesos: number;
}

export interface BusinessIntelligenceMetrics {
  timeRange: BiTimeRange;
  branch: string;
  generatedAt: string;
  summary: BiSummaryMetrics;
  dailyTrend: BiDailyTrendPoint[];
  paymentMix: BiPaymentMixEntry[];
  topProducts: BiTopProductEntry[];
  branchBenchmark: BiBranchBenchmark;
  staffLeaderboard: BiStaffPerformance[];
  crmInsights: BiCrmInsights;
}
