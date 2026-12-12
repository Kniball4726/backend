import { NotFoundException } from '@nestjs/common';
import { Model, Types } from 'mongoose';
import { escapeRegex } from '../../../common/helpers/mongo.helper';
import {
  applyTenantFilter,
  parseCompanyObjectId,
} from '../../../common/helpers/tenant.helper';
import { CustomerDocument } from '../schemas/customer.schema';

export async function searchCustomersForPos(
  customerModel: Model<CustomerDocument>,
  query?: string,
  onlyWithActiveDiscount?: boolean,
  companyId?: string | null,
  options?: { branch?: string; limit?: number; page?: number },
) {
  const filter: Record<string, unknown> = { isActive: true };
  applyTenantFilter(filter, companyId);

  if (
    options?.branch &&
    (options.branch.toUpperCase() === 'LOCALES' ||
      options.branch.toUpperCase() === 'CARRERAS')
  ) {
    filter.branch = options.branch.toUpperCase();
  }

  if (query?.trim()) {
    const regex = new RegExp(escapeRegex(query.trim()), 'i');
    filter.$or = [
      { fullName: regex },
      { email: regex },
      { dni: regex },
      { taxId: regex },
    ];
  }
  if (onlyWithActiveDiscount) {
    filter['activeDiscount.isAvailable'] = true;
  }

  const safeLimit = Math.min(Math.max(1, Number(options?.limit) || 100), 500);
  const safePage = Math.max(1, Number(options?.page) || 1);
  const skip = (safePage - 1) * safeLimit;

  const queryChain = customerModel.find(filter).sort({ updatedAt: -1 });
  if (skip > 0 && typeof queryChain.skip === 'function') {
    queryChain.skip(skip);
  }
  return queryChain.limit(safeLimit).lean();
}

export async function findCustomerById(
  customerModel: Model<CustomerDocument>,
  customerId: string,
  companyId?: string | null,
) {
  if (!Types.ObjectId.isValid(customerId)) {
    throw new NotFoundException('ID de cliente inválido');
  }

  const companyObjectId = parseCompanyObjectId(companyId);
  const customer = companyObjectId
    ? await customerModel
        .findOne({
          _id: new Types.ObjectId(customerId),
          companyId: companyObjectId,
        })
        .lean()
    : await customerModel.findById(customerId).lean();

  if (!customer) {
    throw new NotFoundException('Cliente no encontrado en el CRM');
  }
  return customer;
}
