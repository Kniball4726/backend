import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import {
  getConnectedDb,
  parseObjectIdOrThrow,
} from '../../../common/helpers/mongo.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { assertRegisterOwnership } from '../domain/treasury.formatters';
import {
  aggregateRegisterOperations,
  aggregateRegisterSales,
  buildRegisterSummary,
} from '../domain/treasury-reconciliation.calculator';

@Injectable()
export class TreasurySummaryService {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  /**
   * Obtiene el arqueo y resumen de ventas agrupado por cada forma de pago para una caja.
   */
  async getRegisterSummary(
    registerId: string,
    user: AuthenticatedUser,
    declaredCash?: number,
    existingRegisterDoc?: Record<string, unknown>,
  ) {
    const regObjId = parseObjectIdOrThrow(registerId, 'ID de caja inválido');
    const db = getConnectedDb(this.connection);
    const registersCol = db.collection(COLLECTION_NAMES.CASH_REGISTERS);
    const existing =
      existingRegisterDoc ?? (await registersCol.findOne({ _id: regObjId }));

    if (!existing) {
      throw new NotFoundException('Caja no encontrada');
    }

    assertRegisterOwnership(
      existing,
      user,
      'No tienes permiso para ver el resumen de caja de otro vendedor.',
    );

    const openedAt =
      existing.openedAt instanceof Date
        ? existing.openedAt
        : new Date(String(existing.openedAt));
    const closedAt = existing.closedAt
      ? existing.closedAt instanceof Date
        ? existing.closedAt
        : new Date(String(existing.closedAt))
      : new Date();

    const salesCol = db.collection(COLLECTION_NAMES.SALES);
    const salesCursor = salesCol?.find?.({
      status: 'COMPLETED',
      $or: [
        { registerId: regObjId },
        {
          cashierId: existing.userId,
          createdAt: { $gte: openedAt, $lte: closedAt },
        },
      ],
    });
    const sales =
      salesCursor && typeof salesCursor.toArray === 'function'
        ? await salesCursor.toArray()
        : [];

    const opsCol = db.collection(COLLECTION_NAMES.CASH_OPERATIONS);
    const opsCursor = opsCol?.find?.({
      $or: [
        { registerId: regObjId },
        {
          userId: existing.userId,
          createdAt: { $gte: openedAt, $lte: closedAt },
        },
      ],
    });
    const ops =
      opsCursor && typeof opsCursor.toArray === 'function'
        ? await opsCursor.toArray()
        : [];

    const salesTotals = aggregateRegisterSales(
      sales as Array<Record<string, unknown>>,
    );
    const operationsTotals = aggregateRegisterOperations(
      ops as Array<Record<string, unknown>>,
    );

    return buildRegisterSummary({
      registerDoc: existing,
      openedAt,
      closedAt,
      salesTotals,
      operationsTotals,
      declaredCash,
    });
  }
}
