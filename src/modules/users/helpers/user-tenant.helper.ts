import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { AuthenticatedUser, UserRole } from '../../../common/enums/role.enum';
import { assertActorTenantScope } from '../../../common/helpers/tenant.helper';
import { ConnectedMongoDb } from '../../../common/helpers/mongo.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';

export interface ResolvedCompanyAssignment {
  companyId: Types.ObjectId | null;
  companyName: string | null;
}

interface CompanyRecord {
  _id: Types.ObjectId;
  name: string;
  status?: string;
}

export async function resolveCompanyForNewUser(params: {
  requesterRole?: UserRole;
  requesterUser?: AuthenticatedUser;
  requestedCompanyId?: string | null;
  db?: ConnectedMongoDb;
}): Promise<ResolvedCompanyAssignment> {
  const { requesterRole, requesterUser, requestedCompanyId, db } = params;

  if (requesterRole === UserRole.ADMIN) {
    if (!requesterUser) {
      throw new ForbiddenException(
        'La operación requiere un administrador autenticado.',
      );
    }
    const companyId = assertActorTenantScope(requesterUser);
    if (!companyId) {
      throw new ForbiddenException(
        'El administrador no tiene una empresa asignada.',
      );
    }
    return {
      companyId: new Types.ObjectId(companyId),
      companyName: requesterUser.companyName || null,
    };
  }

  if (requesterRole === UserRole.MASTER) {
    const companyId = requestedCompanyId?.trim() || requesterUser?.companyId || null;
    if (!companyId) {
      return { companyId: null, companyName: null };
    }
    if (!Types.ObjectId.isValid(companyId)) {
      throw new BadRequestException('La empresa seleccionada no es válida');
    }
    if (!db) {
      throw new BadRequestException(
        'No se pudo validar la empresa seleccionada.',
      );
    }
    const company = await db
        .collection<CompanyRecord>(COLLECTION_NAMES.COMPANIES)
        .findOne({ _id: new Types.ObjectId(companyId) });
    if (!company || company.status !== 'ACTIVE') {
      throw new BadRequestException(
        'La empresa seleccionada no existe o no está activa.',
      );
    }
    return { companyId: company._id, companyName: company.name };
  }

  return { companyId: null, companyName: null };
}

export function buildUsersListQuery(params: {
  requesterRole?: UserRole;
  requesterUser?: AuthenticatedUser;
  companyIdFilter?: string;
}): Record<string, unknown> {
  const { requesterRole, requesterUser, companyIdFilter } = params;
  const query: Record<string, unknown> = {};

  if (requesterRole === UserRole.ADMIN) {
    const companyId = assertActorTenantScope(requesterUser);
    if (!companyId) {
      throw new ForbiddenException(
        'El administrador no tiene una empresa asignada.',
      );
    }
    query.companyId = new Types.ObjectId(companyId);
  } else if (requesterRole === UserRole.MASTER && companyIdFilter !== undefined) {
    if (!Types.ObjectId.isValid(companyIdFilter)) {
      throw new BadRequestException('El filtro de empresa no es válido');
    }
    query.companyId = new Types.ObjectId(companyIdFilter);
  }

  return query;
}
