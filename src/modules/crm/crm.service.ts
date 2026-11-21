import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { escapeRegex } from '../../common/helpers/mongo.helper';
import { MasterService } from '../master/master.service';
import {
  applyAssignedDiscountToCustomer,
  assertMasterCrmRules,
  buildNewCustomerDoc,
} from './domain/crm-discount.domain';
import { AssignDiscountDto, CreateOrLoadCustomerDto } from './dto/customer.dto';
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

  private notifyDiscountAssigned(payload: unknown, isAvailable: boolean) {
    if (!isAvailable) return;
    void this.masterService?.dispatchWebhookEvent(
      'customer.discount_assigned',
      payload as Record<string, unknown>,
    );
  }

  async registerCustomerWithDiscount(
    dto: CreateOrLoadCustomerDto,
    crmUserId: string,
    assignedBranch: 'LOCALES' | 'CARRERAS' = 'LOCALES',
  ) {
    await this.validateMasterCrmRules(dto.discountPercentage);

    const now = new Date();
    const normalizedEmail = dto.email.toLowerCase().trim();
    const existing = await this.customerModel
      .findOne({ email: normalizedEmail })
      .exec();

    if (existing) {
      existing.fullName = dto.fullName;
      existing.branch = assignedBranch;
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

    const newCustomerDoc = buildNewCustomerDoc({
      fullName: dto.fullName,
      normalizedEmail,
      branch: assignedBranch,
      discountPercentage: dto.discountPercentage,
      crmUserId,
      now,
    });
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
  ) {
    await this.validateMasterCrmRules(dto.discountPercentage);

    if (!Types.ObjectId.isValid(customerId)) {
      throw new NotFoundException('ID de cliente inválido');
    }

    const customer = await this.customerModel.findById(customerId).exec();
    if (!customer) {
      throw new NotFoundException('Cliente no encontrado en el CRM');
    }

    applyAssignedDiscountToCustomer(customer, {
      discountPercentage: dto.discountPercentage,
      crmUserId,
      forceAvailable: true,
    });

    await customer.save();
    return customer.toObject();
  }

  async searchForPos(query?: string, onlyWithActiveDiscount?: boolean) {
    const filter: Record<string, unknown> = { isActive: true };

    if (query && query.trim().length > 0) {
      const regex = new RegExp(escapeRegex(query.trim()), 'i');
      filter.$or = [{ fullName: regex }, { email: regex }];
    }
    if (onlyWithActiveDiscount) {
      filter['activeDiscount.isAvailable'] = true;
    }

    return this.customerModel
      .find(filter)
      .sort({ updatedAt: -1 })
      .limit(50)
      .lean();
  }

  async findById(customerId: string) {
    if (!Types.ObjectId.isValid(customerId)) {
      throw new NotFoundException('ID de cliente inválido');
    }
    const customer = await this.customerModel.findById(customerId).lean();
    if (!customer) {
      throw new NotFoundException('Cliente no encontrado en el CRM');
    }
    return customer;
  }

  consumeCustomerDiscountInTransaction(
    customerId: string,
    receiptNumber: string,
    session?: ClientSession,
  ): Promise<ConsumedCustomerDiscount> {
    return consumeDiscountInTransaction(
      this.customerModel,
      customerId,
      receiptNumber,
      session,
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
