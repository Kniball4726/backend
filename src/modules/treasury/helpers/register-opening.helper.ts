import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { AuthenticatedUser, UserRole } from '../../../common/enums/role.enum';
import { ConnectedMongoDb } from '../../../common/helpers/mongo.helper';

export type CashRegistersCollection = ReturnType<ConnectedMongoDb['collection']>;

/**
 * Valida las reglas de apertura de caja y determina el saldo inicial en centavos.
 * IMPORTANTE: Para "Ventas Sucursal" mantiene estrictamente el orden de consultas:
 * 1) Verificar Caja Consolidada abierta en la sucursal
 * 2) Verificar caja propia "Ventas Sucursal" abierta del vendedor
 */
export async function resolveOpeningInitialBalanceCents(params: {
  registersCol: CashRegistersCollection;
  boxType: 'Ventas Sucursal' | 'Caja Consolidada';
  branch: string;
  userObjId: Types.ObjectId | null;
  companyObjId?: Types.ObjectId | null;
  user: AuthenticatedUser;
}): Promise<number> {
  const { registersCol, boxType, branch, userObjId, companyObjId, user } = params;
  const tenantFilter = companyObjId ? { companyId: companyObjId } : {};

  if (boxType === 'Ventas Sucursal') {
    const consolidatedOpen = await registersCol.findOne({
      ...tenantFilter,
      branch,
      boxType: 'Caja Consolidada',
      status: 'ABIERTA',
    });
    if (consolidatedOpen) {
      throw new BadRequestException({
        code: 'CONSOLIDATED_REGISTER_OPEN',
        message:
          'Existe una Caja Consolidada abierta en la sucursal. Debe cerrarse antes de abrir cajas individuales de Ventas Sucursal.',
      });
    }

    const userFilter = userObjId
      ? { userId: userObjId }
      : { userFullName: user.fullName };
    const ownOpenRegister = await registersCol.findOne({
      ...tenantFilter,
      ...userFilter,
      boxType: 'Ventas Sucursal',
      status: 'ABIERTA',
    });
    if (ownOpenRegister) {
      throw new BadRequestException({
        code: 'USER_ALREADY_HAS_OPEN_REGISTER',
        message: `El operador ${user.fullName} ya tiene una caja "Ventas Sucursal" abierta en ${ownOpenRegister.branch}. Debe cerrarla antes de abrir otra.`,
      });
    }

    return 0;
  }

  if (boxType === 'Caja Consolidada') {
    if (user.role === UserRole.CASHIER) {
      throw new BadRequestException({
        code: 'CASHIER_CANNOT_OPEN_CONSOLIDATED',
        message:
          'Los vendedores solo pueden abrir cajas individuales de tipo Ventas Sucursal.',
      });
    }

    const anyOpen = await registersCol.findOne({
      ...tenantFilter,
      branch,
      status: 'ABIERTA',
    });
    if (anyOpen) {
      throw new BadRequestException({
        code: 'OPEN_REGISTERS_EXIST_FOR_CONSOLIDATED',
        message:
          'Al abrir una Caja Consolidada no pueden haber cajas abiertas de ningún tipo para la sucursal.',
      });
    }

    const lastClosedPerSeller = await registersCol
      .aggregate<{ lastBalanceCents: number }>([
        {
          $match: {
            ...tenantFilter,
            branch,
            status: 'CERRADA',
            boxType: 'Ventas Sucursal',
          },
        },
        { $sort: { closedAt: -1 } },
        {
          $group: {
            _id: '$userId',
            lastBalanceCents: { $first: '$currentBalanceCents' },
          },
        },
      ])
      .toArray();

    return lastClosedPerSeller.reduce(
      (sum, r) => sum + Math.max(0, Number(r.lastBalanceCents || 0)),
      0,
    );
  }

  return 0;
}

export function buildNewRegisterDoc(params: {
  userObjId: Types.ObjectId | null;
  companyObjId?: Types.ObjectId | null;
  userFullName?: string;
  branch: string;
  boxType: 'Ventas Sucursal' | 'Caja Consolidada';
  initialBalanceCents: number;
  observations?: string;
  now?: Date;
}) {
  const now = params.now ?? new Date();
  return {
    _id: new Types.ObjectId(),
    ...(params.companyObjId ? { companyId: params.companyObjId } : {}),
    userId: params.userObjId,
    userFullName: params.userFullName || 'Operador',
    branch: params.branch,
    boxType: params.boxType,
    status: 'ABIERTA' as const,
    initialBalanceCents: params.initialBalanceCents,
    currentBalanceCents: params.initialBalanceCents,
    observations: params.observations || null,
    openedAt: now,
    closedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}
