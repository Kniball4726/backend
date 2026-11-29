import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { escapeRegex } from '../../common/helpers/mongo.helper';
import {
  applyTenantFilter,
  parseCompanyObjectId,
} from '../../common/helpers/tenant.helper';
import { MasterService } from '../master/master.service';
import {
  applyAssignedDiscountToCustomer,
  assertMasterCrmRules,
  buildNewCustomerDoc,
} from './domain/crm-discount.domain';
import {
  AssignDiscountDto,
  CreateOrLoadCustomerDto,
  UpdateCustomerDto,
} from './dto/customer.dto';
import {
  ConsumedCustomerDiscount,
  consumeDiscountInTransaction,
  restoreDiscountInTransaction,
} from './helpers/crm-discount-transaction.helper';
import { Customer, CustomerDocument } from './schemas/customer.schema';

@Injectable()
export class CrmService {
  constructor(
    @InjectModel(Customer.name)
    private readonly customerModel: Model<CustomerDocument>,
    @Optional() private readonly masterService?: MasterService,
  ) {}

  private async validateMasterCrmRules(discountPercentage: number) {
    if (!this.masterService) return;
    const settings = await this.masterService.getSettings();
    assertMasterCrmRules(settings, discountPercentage);
  }

  private notifyDiscountAssigned(
    payload: unknown,
    isAvailable: boolean,
    companyId?: string | null,
  ) {
    if (!isAvailable) return;
    const obj = payload as Record<string, unknown>;
    const resolvedCompanyId =
      companyId ?? (obj?.companyId ? String(obj.companyId) : null);
    void this.masterService?.dispatchWebhookEvent(
      'customer.discount_assigned',
      obj,
      resolvedCompanyId,
    );
  }

  async registerCustomerWithDiscount(
    dto: CreateOrLoadCustomerDto,
    crmUserId: string,
    assignedBranch: 'LOCALES' | 'CARRERAS' = 'LOCALES',
    companyId?: string | null,
  ) {
    await this.validateMasterCrmRules(dto.discountPercentage);

    const now = new Date();
    const normalizedEmail = dto.email.toLowerCase().trim();
    const findFilter: Record<string, unknown> = { email: normalizedEmail };
    applyTenantFilter(findFilter, companyId);
    const existing = await this.customerModel.findOne(findFilter).exec();

    if (existing) {
      existing.fullName = dto.fullName;
      existing.branch = assignedBranch;
      if (dto.dni !== undefined) {
        existing.dni = dto.dni?.trim() || null;
      }
      if (dto.taxId !== undefined) {
        existing.taxId = dto.taxId?.trim() || null;
      }
      if (dto.ivaCondition !== undefined) {
        existing.ivaCondition = dto.ivaCondition;
      }
      const isAvailable = applyAssignedDiscountToCustomer(existing, {
        discountPercentage: dto.discountPercentage,
        crmUserId,
        now,
      });

      await existing.save();
      const updatedObj = existing.toObject();
      this.notifyDiscountAssigned(updatedObj, isAvailable);
      return updatedObj;
    }

    const companyObjId = parseCompanyObjectId(companyId);
    const newCustomerDoc = {
      ...(companyObjId ? { companyId: companyObjId } : {}),
      ...buildNewCustomerDoc({
        fullName: dto.fullName,
        normalizedEmail,
        branch: assignedBranch,
        dni: dto.dni,
        taxId: dto.taxId,
        ivaCondition: dto.ivaCondition,
        discountPercentage: dto.discountPercentage,
        crmUserId,
        now,
      }),
    };
    const created = await this.customerModel.create(newCustomerDoc);
    const createdObj = created.toObject();
    this.notifyDiscountAssigned(
      createdObj,
      newCustomerDoc.activeDiscount.isAvailable,
    );
    return createdObj;
  }

  async assignDiscount(
    customerId: string,
    dto: AssignDiscountDto,
    crmUserId: string,
    companyId?: string | null,
  ) {
    await this.validateMasterCrmRules(dto.discountPercentage);

    if (!Types.ObjectId.isValid(customerId)) {
      throw new NotFoundException('ID de cliente inválido');
    }

    const companyObjId = parseCompanyObjectId(companyId);
    const customer = companyObjId
      ? await this.customerModel
          .findOne({ _id: new Types.ObjectId(customerId), companyId: companyObjId })
          .exec()
      : await this.customerModel.findById(customerId).exec();
    if (!customer) {
      throw new NotFoundException('Cliente no encontrado en el CRM');
    }

    if (dto.dni !== undefined) {
      customer.dni = dto.dni?.trim() || null;
    }
    if (dto.taxId !== undefined) {
      customer.taxId = dto.taxId?.trim() || null;
    }
    if (dto.ivaCondition !== undefined) {
      customer.ivaCondition = dto.ivaCondition;
    }

    applyAssignedDiscountToCustomer(customer, {
      discountPercentage: dto.discountPercentage,
      crmUserId,
      forceAvailable: true,
    });

    await customer.save();
    return customer.toObject();
  }

  async updateCustomer(
    customerId: string,
    dto: UpdateCustomerDto,
    actorId: string,
    companyId?: string | null,
  ) {
    if (!Types.ObjectId.isValid(customerId)) {
      throw new NotFoundException('ID de cliente inválido');
    }

    if (dto.discountPercentage !== undefined && dto.discountPercentage > 0) {
      await this.validateMasterCrmRules(dto.discountPercentage);
    }

    const companyObjId = parseCompanyObjectId(companyId);
    const customer = companyObjId
      ? await this.customerModel
          .findOne({
            _id: new Types.ObjectId(customerId),
            companyId: companyObjId,
          })
          .exec()
      : await this.customerModel.findById(customerId).exec();

    if (!customer) {
      throw new NotFoundException('Cliente no encontrado en el CRM');
    }

    if (dto.fullName !== undefined) {
      customer.fullName = dto.fullName.trim();
    }
    if (dto.email !== undefined) {
      customer.email = dto.email.toLowerCase().trim();
    }
    if (dto.branch !== undefined) {
      customer.branch = dto.branch;
    }
    if (dto.dni !== undefined) {
      customer.dni = dto.dni?.trim() || null;
    }
    if (dto.taxId !== undefined) {
      customer.taxId = dto.taxId?.trim() || null;
    }
    if (dto.ivaCondition !== undefined) {
      customer.ivaCondition = dto.ivaCondition;
    }
    if (dto.isActive !== undefined) {
      customer.isActive = dto.isActive;
    }
    if (dto.discountPercentage !== undefined) {
      applyAssignedDiscountToCustomer(customer, {
        discountPercentage: dto.discountPercentage,
        crmUserId: actorId,
        forceAvailable: true,
      });
    }

    await customer.save();
    return customer.toObject();
  }

  async deleteCustomer(
    customerId: string,
    actorId: string,
    companyId?: string | null,
  ) {
    if (!Types.ObjectId.isValid(customerId)) {
      throw new NotFoundException('ID de cliente inválido');
    }

    const companyObjId = parseCompanyObjectId(companyId);
    const customer = companyObjId
      ? await this.customerModel
          .findOne({
            _id: new Types.ObjectId(customerId),
            companyId: companyObjId,
          })
          .exec()
      : await this.customerModel.findById(customerId).exec();

    if (!customer) {
      throw new NotFoundException('Cliente no encontrado en el CRM');
    }

    customer.isActive = false;
    await customer.save();

    return {
      success: true,
      message: `Cliente "${customer.fullName}" eliminado correctamente`,
    };
  }

  async searchForPos(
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

    if (query && query.trim().length > 0) {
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

    const queryChain = this.customerModel.find(filter).sort({ updatedAt: -1 });
    if (skip > 0 && typeof queryChain.skip === 'function') {
      queryChain.skip(skip);
    }
    return queryChain.limit(safeLimit).lean();
  }

  async findById(customerId: string, companyId?: string | null) {
    if (!Types.ObjectId.isValid(customerId)) {
      throw new NotFoundException('ID de cliente inválido');
    }
    const companyObjId = parseCompanyObjectId(companyId);
    const customer = companyObjId
      ? await this.customerModel
          .findOne({ _id: new Types.ObjectId(customerId), companyId: companyObjId })
          .lean()
      : await this.customerModel.findById(customerId).lean();
    if (!customer) {
      throw new NotFoundException('Cliente no encontrado en el CRM');
    }
    return customer;
  }

  consumeCustomerDiscountInTransaction(
    customerId: string,
    receiptNumber: string,
    session?: ClientSession,
    companyId?: string | null,
  ): Promise<ConsumedCustomerDiscount> {
    return consumeDiscountInTransaction(
      this.customerModel,
      customerId,
      receiptNumber,
      session,
      companyId,
    );
  }

  restoreCustomerDiscountInTransaction(
    customerId: string | Types.ObjectId,
    receiptNumber: string,
    session?: ClientSession,
  ): Promise<void> {
    return restoreDiscountInTransaction(
      this.customerModel,
      customerId,
      receiptNumber,
      session,
    );
  }
}
