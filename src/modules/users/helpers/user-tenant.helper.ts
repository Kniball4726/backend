import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { AuthenticatedUser, UserRole } from '../../../common/enums/role.enum';
import { ConnectedMongoDb } from '../../../common/helpers/mongo.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';

export interface ResolvedCompanyAssignment {
  companyId: Types.ObjectId | null;
  companyName: string | null;
}

interface CompanyRecord {
  _id: Types.ObjectId;
  name: string;
}

async function findDefaultCompany(
  db?: ConnectedMongoDb,
): Promise<ResolvedCompanyAssignment> {
  if (!db) {
    return { companyId: null, companyName: null };
  }
  const defaultCompany = await db
    .collection<CompanyRecord>(COLLECTION_NAMES.COMPANIES)
    .findOne({ isDefault: true });

  if (!defaultCompany) {
    return { companyId: null, companyName: null };
  }
  return {
    companyId: defaultCompany._id,
    companyName: defaultCompany.name,
  };
}

export async function resolveCompanyForNewUser(params: {
  requesterRole?: UserRole;
  requesterUser?: AuthenticatedUser;
  requestedCompanyId?: string | null;
  db?: ConnectedMongoDb;
}): Promise<ResolvedCompanyAssignment> {
  const { requesterRole, requesterUser, requestedCompanyId, db } = params;

  if (requesterRole === UserRole.ADMIN) {
    if (
      requesterUser?.companyId &&
      Types.ObjectId.isValid(requesterUser.companyId)
    ) {
      return {
        companyId: new Types.ObjectId(requesterUser.companyId),
        companyName: requesterUser.companyName || null,
      };
    }
    return findDefaultCompany(db);
  }

  if (requesterRole === UserRole.MASTER) {
    if (requestedCompanyId && Types.ObjectId.isValid(requestedCompanyId) && db) {
      const company = await db
        .collection<CompanyRecord>(COLLECTION_NAMES.COMPANIES)
        .findOne({ _id: new Types.ObjectId(requestedCompanyId) });
      if (!company) {
        throw new BadRequestException('La empresa seleccionada no existe');
      }
      return {
        companyId: company._id,
        companyName: company.name,
      };
    }
    return findDefaultCompany(db);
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

  if (requesterRole === UserRole.ADMIN && requesterUser?.companyId) {
    if (Types.ObjectId.isValid(requesterUser.companyId)) {
      query.companyId = new Types.ObjectId(requesterUser.companyId);
    }
  } else if (requesterRole === UserRole.MASTER && companyIdFilter) {
    if (Types.ObjectId.isValid(companyIdFilter)) {
      query.companyId = new Types.ObjectId(companyIdFilter);
    }
  }

  return query;
}
