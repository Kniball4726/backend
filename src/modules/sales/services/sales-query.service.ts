import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import {
  AuthenticatedUser,
  UserRole,
} from '../../../common/enums/role.enum';
import {
  applyTenantFilter,
  assertSameTenant,
  resolveScopedCompanyId,
} from '../../../common/helpers/tenant.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { Sale, SaleDocument } from '../schemas/sale.schema';

@Injectable()
export class SalesQueryService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(Sale.name) private readonly saleModel: Model<SaleDocument>,
  ) {}

  /**
   * Lista ventas aplicando aislamiento por rol:
   * - Rol CASHIER: ve exclusivamente sus propias ventas (filtradas por cashierId).
   * - Rol ADMIN / MASTER: ve todas las ventas o puede filtrar por cashierId.
   */
  async findAllSales(
    limit = 50,
    user?: AuthenticatedUser,
    targetCashierId?: string,
    activeRegisterOnly = false,
    options?: { from?: string; to?: string; page?: number },
  ) {
    const companyId = resolveScopedCompanyId(user);
    const filter: Record<string, unknown> = {};
    applyTenantFilter(filter, companyId);
    if (user?.role === UserRole.CASHIER && Types.ObjectId.isValid(user.sub)) {
      filter.cashierId = new Types.ObjectId(user.sub);
    } else if (targetCashierId && Types.ObjectId.isValid(targetCashierId)) {
      filter.cashierId = new Types.ObjectId(targetCashierId);
    }

    if (options?.from || options?.to) {
      const createdRange: Record<string, Date> = {};
      if (options.from) {
        const fromDate = new Date(options.from);
        if (!isNaN(fromDate.getTime())) createdRange.$gte = fromDate;
      }
      if (options.to) {
        const toDate = new Date(options.to);
        if (!isNaN(toDate.getTime())) createdRange.$lte = toDate;
      }
      if (Object.keys(createdRange).length > 0) {
        filter.createdAt = createdRange;
      }
    }

    if (activeRegisterOnly && this.connection?.db) {
      const cashierToCheck =
        user?.role === UserRole.CASHIER ? user.sub : targetCashierId;
      if (cashierToCheck && Types.ObjectId.isValid(cashierToCheck)) {
        const regFilter: Record<string, unknown> = {
          userId: new Types.ObjectId(cashierToCheck),
          status: 'ABIERTA',
          boxType: 'Ventas Sucursal',
        };
        applyTenantFilter(regFilter, companyId);
        const openReg = await this.connection.db
          .collection(COLLECTION_NAMES.CASH_REGISTERS)
          .findOne(regFilter);

        if (!openReg) {
          // Si el vendedor no tiene caja abierta activa, sus ventas activas son 0
          return [];
        }

        const openDate =
          openReg.openedAt instanceof Date
            ? openReg.openedAt
            : new Date(String(openReg.openedAt));

        filter.$or = [
          { registerId: openReg._id },
          {
            cashierId: new Types.ObjectId(cashierToCheck),
            createdAt: { $gte: openDate },
          },
        ];
      }
    }

    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
    const safePage = Math.max(1, Number(options?.page) || 1);
    const skip = (safePage - 1) * safeLimit;

    const queryChain = this.saleModel.find(filter).sort({ createdAt: -1 });
    if (skip > 0 && typeof queryChain.skip === 'function') {
      queryChain.skip(skip);
    }
    const sales = await queryChain.limit(safeLimit).lean();

    if (!this.connection?.db || sales.length === 0) {
      return sales;
    }

    const cashierIds = Array.from(
      new Set(
        sales
          .map((s: any) => (s.cashierId ? s.cashierId.toString() : null))
          .filter(Boolean),
      ),
    ).map((id) => new Types.ObjectId(id as string));

    const cashierFilter: Record<string, unknown> = {
      _id: { $in: cashierIds },
    };
    applyTenantFilter(cashierFilter, companyId);
    const cashiers =
      cashierIds.length > 0
        ? await this.connection.db
            .collection('users')
            .find(cashierFilter, {
              projection: { fullName: 1, email: 1, branch: 1, role: 1 },
            })
            .toArray()
        : [];

    const cashierMap = new Map(
      cashiers.map((c: any) => [
        c._id.toString(),
        {
          id: c._id.toString(),
          fullName: c.fullName,
          email: c.email,
          branch: c.branch || 'LOCALES',
          role: c.role,
        },
      ]),
    );

    return sales.map((s: any) => ({
      ...s,
      cashierSnapshot: s.cashierId
        ? cashierMap.get(s.cashierId.toString()) || null
        : null,
    }));
  }

  async findByReceiptNumber(
    receiptNumber: string,
    user?: AuthenticatedUser,
  ) {
    const filter: Record<string, unknown> = {
      receiptNumber: receiptNumber.trim().toUpperCase(),
    };
    applyTenantFilter(filter, resolveScopedCompanyId(user));
    const sale = await this.saleModel
      .findOne(filter)
      .lean();
    if (!sale) {
      throw new NotFoundException(`Ticket "${receiptNumber}" no encontrado`);
    }

    assertSameTenant(
      sale.companyId,
      user,
      'No tienes permiso para consultar comprobantes de ventas de otra empresa.',
    );

    if (
      user?.role === UserRole.CASHIER &&
      sale.cashierId &&
      sale.cashierId.toString() !== user.sub
    ) {
      throw new ForbiddenException(
        'No tienes permiso para consultar comprobantes de ventas de otro vendedor.',
      );
    }

    return sale;
  }
}
