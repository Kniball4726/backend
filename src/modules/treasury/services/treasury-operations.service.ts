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
  ) {
    const db = getConnectedDb(this.connection);
    const filter: Record<string, unknown> = {};

    if (user.role === UserRole.CASHIER) {
      filter.branch = user.branch || BranchName.LOCALES;
    } else if (branch && branch.trim()) {
      filter.branch = branch.trim().toUpperCase();
    }

    if (user.role === UserRole.CASHIER && Types.ObjectId.isValid(user.sub)) {
      filter.userId = new Types.ObjectId(user.sub);
    }

    const docs = await db
      .collection(COLLECTION_NAMES.CASH_OPERATIONS)
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(Math.min(limit, 200))
      .toArray();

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
        assertRegisterOwnership(
          candidate,
          user,
          'No puedes registrar gastos u operaciones sobre la caja de otro vendedor.',
        );
      }
      openRegister = candidate;
    } else if (userObjId) {
      openRegister = await registersCol.findOne(
        { branch, userId: userObjId, status: 'ABIERTA' },
        { sort: { openedAt: -1 } },
      );
    }

    if (!openRegister && user.role !== UserRole.CASHIER) {
      openRegister = await registersCol.findOne(
        { branch, status: 'ABIERTA' },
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
