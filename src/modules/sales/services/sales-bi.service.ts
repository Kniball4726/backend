import { Injectable } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model } from 'mongoose';
import { centsToPesos, pesosToCents } from '../../../common/helpers/money.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import {
  buildBusinessIntelligenceReport,
  resolveBiStartDate,
} from '../domain/sales-bi.aggregator';
import {
  BiCashierInfo,
  BiRawSaleRecord,
  BiTimeRange,
  BusinessIntelligenceMetrics,
} from '../domain/sales-bi.types';
import { Sale, SaleDocument } from '../schemas/sale.schema';

export type { BusinessIntelligenceMetrics, BiTimeRange } from '../domain/sales-bi.types';

@Injectable()
export class SalesBiService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(Sale.name) private readonly saleModel: Model<SaleDocument>,
  ) {}

  /**
   * Genera el conjunto completo de métricas de Inteligencia de Negocios (BI)
   * agrupando datos de ventas, tesorería, formas de pago y CRM.
   */
  async getBusinessIntelligence(
    timeRange: BiTimeRange = '7d',
    branchFilter = 'ALL',
  ): Promise<BusinessIntelligenceMetrics> {
    const now = new Date();
    const startDate = resolveBiStartDate(timeRange, now);
    const targetBranch = branchFilter.toUpperCase();

    const userMap = await this.loadCashierMap();
    const salesQuery: Record<string, unknown> = startDate
      ? { createdAt: { $gte: startDate } }
      : {};

    const rawSales = (await this.saleModel
      .find(salesQuery)
      .sort({ createdAt: 1 })
      .lean()) as unknown as BiRawSaleRecord[];

    const totalExpensesPesos = await this.loadTreasuryExpensesPesos(
      startDate,
      targetBranch,
    );

    return buildBusinessIntelligenceReport({
      rawSales,
      userMap,
      totalExpensesPesos,
      timeRange,
      targetBranch,
      startDate,
      now,
    });
  }

  private async loadCashierMap(): Promise<Map<string, BiCashierInfo>> {
    const userMap = new Map<string, BiCashierInfo>();
    if (!this.connection?.db) return userMap;

    try {
      const users = await this.connection.db
        .collection(COLLECTION_NAMES.USERS)
        .find({}, { projection: { fullName: 1, email: 1, branch: 1 } })
        .toArray();

      for (const user of users) {
        userMap.set(String(user._id), {
          fullName: String(user.fullName || 'Operador'),
          email: String(user.email || ''),
          branch: String(user.branch || 'LOCALES').toUpperCase(),
        });
      }
    } catch {
      // Fallback silencioso si no se pueden leer usuarios
    }
    return userMap;
  }

  private async loadTreasuryExpensesPesos(
    startDate: Date | null,
    targetBranch: string,
  ): Promise<number> {
    if (!this.connection?.db) return 0;

    try {
      const opsQuery: Record<string, unknown> = {
        type: { $in: ['GASTO', 'EGRESO_EXTRAORDINARIO'] },
        ...(startDate ? { createdAt: { $gte: startDate } } : {}),
        ...(targetBranch !== 'ALL' ? { branch: targetBranch } : {}),
      };

      const operations = await this.connection.db
        .collection(COLLECTION_NAMES.CASH_OPERATIONS)
        .find(opsQuery)
        .toArray();

      const expensesCents = operations.reduce(
        (acc, op) =>
          acc + (Number(op.amountCents) || pesosToCents(Number(op.amount || 0))),
        0,
      );
      return centsToPesos(expensesCents);
    } catch {
      return 0;
    }
  }
}
