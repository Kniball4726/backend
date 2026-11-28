import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import {
  AuthenticatedUser,
  BranchName,
  UserRole,
} from '../../../common/enums/role.enum';
import { pesosToCents } from '../../../common/helpers/money.helper';
import { getConnectedDb } from '../../../common/helpers/mongo.helper';
import {
  applyTenantFilter,
  assertSameTenant,
  parseCompanyObjectId,
  resolveScopedCompanyId,
} from '../../../common/helpers/tenant.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import {
  assertRegisterOwnership,
  formatOperationDoc,
  resolveTreasuryBranch,
} from '../domain/treasury.formatters';
import { CreateCashOperationDto } from '../dto/treasury.dto';

@Injectable()
export class TreasuryOperationsService {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  formatOperation(doc: Record<string, unknown>) {
    return formatOperationDoc(doc);
  }

  /**
   * Lista operaciones y gastos aplicando aislamiento por usuario:
   * - Rol CASHIER: ve únicamente los movimientos/gastos de sus propias cajas.
   * - Rol ADMIN / MASTER: ve todos los movimientos de la sucursal.
   */
  async listOperations(
    user: AuthenticatedUser,
    branch?: string,
    limit = 50,
    options?: { from?: string; to?: string; page?: number },
  ) {
    const db = getConnectedDb(this.connection);
    const filter: Record<string, unknown> = {};
    applyTenantFilter(filter, resolveScopedCompanyId(user));

    if (user.role === UserRole.CASHIER) {
      filter.branch = user.branch || BranchName.LOCALES;
    } else if (branch && branch.trim()) {
      filter.branch = branch.trim().toUpperCase();
    }

    if (user.role === UserRole.CASHIER && Types.ObjectId.isValid(user.sub)) {
      filter.userId = new Types.ObjectId(user.sub);
    }

    if (options?.from || options?.to) {
      const createdRange: Record<string, Date> = {};
      if (options.from) {
        const d = new Date(options.from);
        if (!isNaN(d.getTime())) createdRange.$gte = d;
      }
      if (options.to) {
        const d = new Date(options.to);
        if (!isNaN(d.getTime())) createdRange.$lte = d;
      }
      if (Object.keys(createdRange).length > 0) {
        filter.createdAt = createdRange;
      }
    }

    const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
    const safePage = Math.max(1, Number(options?.page) || 1);
    const skip = (safePage - 1) * safeLimit;

    const cursor = db
      .collection(COLLECTION_NAMES.CASH_OPERATIONS)
      .find(filter)
      .sort({ createdAt: -1 });
    if (skip > 0 && typeof cursor.skip === 'function') {
      cursor.skip(skip);
    }
    const docs = await cursor.limit(safeLimit).toArray();

    return docs.map((d) =>
      formatOperationDoc(d as unknown as Record<string, unknown>),
    );
  }

  /**
   * Registra una operación de caja o gasto impactando exclusivamente la caja abierta del operador.
   */
  async createOperation(dto: CreateCashOperationDto, user: AuthenticatedUser) {
    const db = getConnectedDb(this.connection);
    const branch = resolveTreasuryBranch(user, dto.branch);
    const amountCents = pesosToCents(dto.amount);

    if (amountCents <= 0) {
      throw new BadRequestException('El importe debe ser mayor a 0');
    }

    const registersCol = db.collection(COLLECTION_NAMES.CASH_REGISTERS);
    const companyObjId = parseCompanyObjectId(resolveScopedCompanyId(user));
    const tenantFilter = companyObjId ? { companyId: companyObjId } : {};
    const userObjId = Types.ObjectId.isValid(user.sub)
      ? new Types.ObjectId(user.sub)
      : null;

    let openRegister = null;
    if (dto.registerId && Types.ObjectId.isValid(dto.registerId)) {
      const candidate = await registersCol.findOne({
        _id: new Types.ObjectId(dto.registerId),
        status: 'ABIERTA',
      });
      if (candidate) {
        assertSameTenant(
          candidate.companyId,
          user,
          'No puedes registrar operaciones o gastos sobre la caja de otra empresa.',
        );
        assertRegisterOwnership(
          candidate,
          user,
          'No puedes registrar gastos u operaciones sobre la caja de otro vendedor.',
        );
      }
      openRegister = candidate;
    } else if (userObjId) {
      openRegister = await registersCol.findOne(
        { ...tenantFilter, branch, userId: userObjId, status: 'ABIERTA' },
        { sort: { openedAt: -1 } },
      );
    }

    if (!openRegister && user.role !== UserRole.CASHIER) {
      openRegister = await registersCol.findOne(
        { ...tenantFilter, branch, status: 'ABIERTA' },
        { sort: { openedAt: -1 } },
      );
    }

    if (!openRegister) {
      throw new BadRequestException({
        code: 'NO_OPEN_REGISTER_FOR_USER',
        message:
          'Debes tener tu propia caja abierta antes de registrar una operación o gasto.',
      });
    }

    const now = new Date();
    const opDoc = {
      _id: new Types.ObjectId(),
      ...(companyObjId ? { companyId: companyObjId } : {}),
      registerId: openRegister._id,
      userId: userObjId,
      userFullName: user.fullName || 'Operador',
      branch,
      type: dto.type,
      category: dto.category || null,
      amountCents,
      detail: dto.detail.trim(),
      createdAt: now,
    };

    await db.collection(COLLECTION_NAMES.CASH_OPERATIONS).insertOne(opDoc);

    const deltaCents =
      dto.type === 'INGRESO_EXTRAORDINARIO' ? amountCents : -amountCents;
    await registersCol.updateOne(
      { _id: openRegister._id },
      {
        $inc: { currentBalanceCents: deltaCents },
        $set: { updatedAt: now },
      },
    );

    return formatOperationDoc(opDoc);
  }
}
