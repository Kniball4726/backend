import { centsToPesos, pesosToCents } from '../../../common/helpers/money.helper';

export interface AggregatedRegisterSales {
  totalSalesCount: number;
  totalSalesCents: number;
  cashSalesCents: number;
  cardSalesCents: number;
  qrMpSalesCents: number;
  qrScSalesCents: number;
  canjesSalesCents: number;
  otherSalesCents: number;
}

export interface AggregatedRegisterOperations {
  totalIncomesCents: number;
  totalWithdrawalsCents: number;
  totalExpensesCents: number;
}

export function aggregateRegisterSales(
  sales: Array<Record<string, unknown>>,
): AggregatedRegisterSales {
  let cashSalesCents = 0;
  let cardSalesCents = 0;
  let qrMpSalesCents = 0;
  let qrScSalesCents = 0;
  let canjesSalesCents = 0;
  let otherSalesCents = 0;
  let totalSalesCents = 0;

  for (const sale of sales) {
    const saleTotal = Number(sale.totalCents || 0);
    totalSalesCents += saleTotal;

    const payments = Array.isArray(sale.payments)
      ? sale.payments
      : Array.isArray(sale.paymentMethods)
        ? sale.paymentMethods
        : [];

    if (payments.length > 0) {
      for (const rawPm of payments) {
        const pm = rawPm as Record<string, unknown>;
        const amt = Number(pm.amountCents || 0);
        const ref = String(pm.reference || '').toUpperCase();
        const method = String(pm.method || '').toUpperCase();

        if (ref.includes('CANJE') || method === 'CANJE') {
          canjesSalesCents += amt;
        } else if (
          ref.includes('MERCADO PAGO') ||
          ref.includes('MERCADOPAGO') ||
          ref.includes('QR MP') ||
          method === 'QR_MERCADOPAGO'
        ) {
          qrMpSalesCents += amt;
        } else if (
          ref.includes('SPORT CLUB') ||
          ref.includes('SANTA FE') ||
          ref.includes('QR SC') ||
          method === 'QR_SANTA_FE'
        ) {
          qrScSalesCents += amt;
        } else if (
          method === 'CARD' ||
          method === 'CARD_CREDIT' ||
          method === 'CARD_DEBIT' ||
          ref.includes('VISA') ||
          ref.includes('MASTERCARD')
        ) {
          cardSalesCents += amt;
        } else if (method === 'CASH') {
          cashSalesCents += amt;
        } else {
          otherSalesCents += amt;
        }
      }
    } else {
      cashSalesCents += saleTotal;
    }
  }

  return {
    totalSalesCount: sales.length,
    totalSalesCents,
    cashSalesCents,
    cardSalesCents,
    qrMpSalesCents,
    qrScSalesCents,
    canjesSalesCents,
    otherSalesCents,
  };
}

export function aggregateRegisterOperations(
  ops: Array<Record<string, unknown>>,
): AggregatedRegisterOperations {
  let totalIncomesCents = 0;
  let totalWithdrawalsCents = 0;
  let totalExpensesCents = 0;

  for (const op of ops) {
    const amt = Number(op.amountCents || 0);
    if (op.type === 'INGRESO_EXTRAORDINARIO') {
      totalIncomesCents += amt;
    } else if (op.type === 'EGRESO_EXTRAORDINARIO') {
      totalWithdrawalsCents += amt;
    } else if (op.type === 'GASTO') {
      totalExpensesCents += amt;
    }
  }

  return {
    totalIncomesCents,
    totalWithdrawalsCents,
    totalExpensesCents,
  };
}

export function buildRegisterSummary(params: {
  registerDoc: Record<string, unknown>;
  openedAt: Date;
  closedAt: Date;
  salesTotals: AggregatedRegisterSales;
  operationsTotals: AggregatedRegisterOperations;
  declaredCash?: number;
}) {
  const {
    registerDoc,
    openedAt,
    closedAt,
    salesTotals,
    operationsTotals,
    declaredCash,
  } = params;

  const initialBalanceCents = Number(registerDoc.initialBalanceCents || 0);
  const expectedCashCents =
    initialBalanceCents +
    salesTotals.cashSalesCents +
    operationsTotals.totalIncomesCents -
    operationsTotals.totalWithdrawalsCents -
    operationsTotals.totalExpensesCents;

  const declaredCashCents =
    typeof declaredCash === 'number'
      ? pesosToCents(declaredCash)
      : ((registerDoc.closureSummary as Record<string, unknown> | undefined)
          ?.declaredCashCents as number | undefined) ?? expectedCashCents;

  const differenceCents = declaredCashCents - expectedCashCents;

  return {
    registerId: String(registerDoc._id),
    userFullName: String(registerDoc.userFullName || 'Operador'),
    branch: String(registerDoc.branch),
    boxType: String(registerDoc.boxType),
    status: String(registerDoc.status),
    openedAt: openedAt.toLocaleString('es-AR'),
    openedAtIso: openedAt.toISOString(),
    closedAt:
      registerDoc.status === 'CERRADA'
        ? closedAt.toLocaleString('es-AR')
        : null,
    closedAtIso:
      registerDoc.status === 'CERRADA' ? closedAt.toISOString() : null,
    totalSalesCount: salesTotals.totalSalesCount,
    totalSalesCents: salesTotals.totalSalesCents,
    totalSales: centsToPesos(salesTotals.totalSalesCents),
    totalsByMethod: {
      cashCents: salesTotals.cashSalesCents,
      cash: centsToPesos(salesTotals.cashSalesCents),
      cardCents: salesTotals.cardSalesCents,
      card: centsToPesos(salesTotals.cardSalesCents),
      qrMpCents: salesTotals.qrMpSalesCents,
      qrMp: centsToPesos(salesTotals.qrMpSalesCents),
      qrScCents: salesTotals.qrScSalesCents,
      qrSc: centsToPesos(salesTotals.qrScSalesCents),
      canjesCents: salesTotals.canjesSalesCents,
      canjes: centsToPesos(salesTotals.canjesSalesCents),
      otherCents: salesTotals.otherSalesCents,
      other: centsToPesos(salesTotals.otherSalesCents),
    },
    operationsSummary: {
      incomesCents: operationsTotals.totalIncomesCents,
      incomes: centsToPesos(operationsTotals.totalIncomesCents),
      withdrawalsCents: operationsTotals.totalWithdrawalsCents,
      withdrawals: centsToPesos(operationsTotals.totalWithdrawalsCents),
      expensesCents: operationsTotals.totalExpensesCents,
      expenses: centsToPesos(operationsTotals.totalExpensesCents),
    },
    initialBalanceCents,
    initialBalance: centsToPesos(initialBalanceCents),
    expectedCashCents,
    expectedCash: centsToPesos(expectedCashCents),
    declaredCashCents,
    declaredCash: centsToPesos(declaredCashCents),
    differenceCents,
    difference: centsToPesos(differenceCents),
  };
}
