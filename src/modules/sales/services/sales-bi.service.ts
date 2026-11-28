import { Injectable } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, PipelineStage } from 'mongoose';
import { centsToPesos, pesosToCents } from '../../../common/helpers/money.helper';
import { applyTenantFilter } from '../../../common/helpers/tenant.helper';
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
   * agrupando datos de ventas, tesorería, formas de pago y CRM con aislamiento multi-tenant.
   * Utiliza proyección mínima y MongoDB Aggregation Pipeline para gastos y volúmenes altos.
   */
  async getBusinessIntelligence(
    timeRange: BiTimeRange = '7d',
    branchFilter = 'ALL',
    companyId?: string | null,
  ): Promise<BusinessIntelligenceMetrics> {
    const now = new Date();
    const startDate = resolveBiStartDate(timeRange, now);
    const targetBranch = branchFilter.toUpperCase();

    const userMap = await this.loadCashierMap(companyId);
    const salesQuery: Record<string, unknown> = startDate
      ? { createdAt: { $gte: startDate } }
      : {};
    applyTenantFilter(salesQuery, companyId);

    const rawSales = await this.loadProjectedSales(salesQuery, targetBranch);

    const totalExpensesPesos = await this.loadTreasuryExpensesPesos(
      startDate,
      targetBranch,
      companyId,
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

  /**
   * Ejecuta pipeline liviano en MongoDB ($match + $project) para transferir únicamente
   * los campos necesarios al agregador de dominio (reduciendo RAM en Render Free).
   * Mantiene compatibilidad con mocks unitarios basados en `.find().sort().lean()`.
   */
  private async loadProjectedSales(
    salesQuery: Record<string, unknown>,
    targetBranch: string,
  ): Promise<BiRawSaleRecord[]> {
    const matchFilter: Record<string, unknown> = { ...salesQuery };
    if (targetBranch !== 'ALL') {
      // Si el documento ya tiene `branch` estampado lo pre-filtra en MongoDB; si es legacy (`branch: null`), lo deja pasar para resolver por cajero
      matchFilter.$or = [{ branch: targetBranch }, { branch: { $exists: false } }, { branch: null }];
    }

    if (typeof (this.saleModel as any).aggregate === 'function') {
      const pipeline: PipelineStage[] = [
        { $match: matchFilter },
        { $sort: { createdAt: 1 } },
        {
          $project: {
            _id: 1,
            status: 1,
            branch: 1,
            cashierId: 1,
            createdAt: 1,
            totalCents: 1,
            discountCents: 1,
            discountPercentageApplied: 1,
            customerId: 1,
            'items.productId': 1,
            'items.sku': 1,
            'items.name': 1,
            'items.quantity': 1,
            'items.lineSubtotalCents': 1,
            'payments.method': 1,
            'payments.amountCents': 1,
            'payments.reference': 1,
          },
        },
      ];
      const aggregated = await this.saleModel.aggregate(pipeline).exec();
      if (Array.isArray(aggregated)) {
        return aggregated as unknown as BiRawSaleRecord[];
      }
    }

    return (await this.saleModel
      .find(salesQuery)
      .sort({ createdAt: 1 })
      .lean()) as unknown as BiRawSaleRecord[];
  }

  private async loadCashierMap(
    companyId?: string | null,
  ): Promise<Map<string, BiCashierInfo>> {
    const userMap = new Map<string, BiCashierInfo>();
    if (!this.connection?.db) return userMap;

    try {
      const userFilter: Record<string, unknown> = {};
      applyTenantFilter(userFilter, companyId);
      const users = await this.connection.db
        .collection(COLLECTION_NAMES.USERS)
        .find(userFilter, { projection: { fullName: 1, email: 1, branch: 1 } })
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
    companyId?: string | null,
  ): Promise<number> {
    if (!this.connection?.db) return 0;

    try {
      const opsQuery: Record<string, unknown> = {
        type: { $in: ['GASTO', 'EGRESO_EXTRAORDINARIO'] },
        ...(startDate ? { createdAt: { $gte: startDate } } : {}),
        ...(targetBranch !== 'ALL' ? { branch: targetBranch } : {}),
      };
      applyTenantFilter(opsQuery, companyId);

      const opsCol = this.connection.db.collection(
        COLLECTION_NAMES.CASH_OPERATIONS,
      );

      // Agregación directa en MongoDB ($match + $group) para evitar traer todos los egresos a RAM
      if (typeof opsCol.aggregate === 'function') {
        const rows = await opsCol
          .aggregate([
            { $match: opsQuery },
            {
              $group: {
                _id: null,
                totalCents: {
                  $sum: {
                    $ifNull: [
                      '$amountCents',
                      { $multiply: [{ $ifNull: ['$amount', 0] }, 100] },
                    ],
                  },
                },
              },
            },
          ])
          .toArray();
        const summedCents = Math.round(Number(rows?.[0]?.totalCents || 0));
        return centsToPesos(summedCents);
      }

      const operations = await opsCol.find(opsQuery).toArray();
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
