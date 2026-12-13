import { BadRequestException } from '@nestjs/common';
import { ClientSession, Model, Types } from 'mongoose';
import { parseObjectIdOrThrow } from '../../../common/helpers/mongo.helper';
import { parseCompanyObjectId } from '../../../common/helpers/tenant.helper';
import { CustomerDocument } from '../schemas/customer.schema';

export interface ConsumedCustomerDiscount {
  customerId: Types.ObjectId;
  fullName: string;
  email: string;
  discountPercentage: number;
}

/**
 * Consume atómicamente el descuento de un solo uso del cliente dentro de la
 * sesión transaccional ACID de la venta en MongoDB.
 */
export async function consumeDiscountInTransaction(
  customerModel: Model<CustomerDocument>,
  customerId: string,
  receiptNumber: string,
  session?: ClientSession,
  companyId?: string | null,
): Promise<ConsumedCustomerDiscount> {
  const customerObjId = parseObjectIdOrThrow(
    customerId,
    'ID de cliente CRM inválido',
  );
  const companyObjId = parseCompanyObjectId(companyId);

  const now = new Date();
  const customer = await customerModel
    .findOneAndUpdate(
      {
        _id: customerObjId,
        isActive: true,
        'activeDiscount.isAvailable': true,
        'activeDiscount.percentage': { $gt: 0 },
        ...(companyObjId ? { companyId: companyObjId } : {}),
      },
      {
        $set: {
          'activeDiscount.isAvailable': false,
          'activeDiscount.consumedAt': now,
          'activeDiscount.consumedInSaleNumber': receiptNumber,
        },
      },
      {
        new: false, // Devuelve el documento justo antes de consumir para leer el porcentaje exacto
        session,
      },
    )
    .exec();

  if (!customer) {
    throw new BadRequestException({
      code: 'CUSTOMER_DISCOUNT_UNAVAILABLE',
      message:
        'El cliente no tiene un descuento vigente disponible en el CRM o ya fue utilizado en una compra anterior.',
    });
  }

  const percentageApplied = customer.activeDiscount.percentage;

  await customerModel
    .updateOne(
      {
        _id: customer._id,
        'discountHistory.status': 'ASSIGNED',
      },
      {
        $set: {
          'discountHistory.$.status': 'CONSUMED',
          'discountHistory.$.consumedAt': now,
          'discountHistory.$.consumedInSaleNumber': receiptNumber,
        },
      },
      { session },
    )
    .exec();

  return {
    customerId: customer._id,
    fullName: customer.fullName,
    email: customer.email,
    discountPercentage: percentageApplied,
  };
}

/**
 * Restaura el descuento CRM de un solo uso si se anula la venta en la que fue consumido.
 */
export async function restoreDiscountInTransaction(
  customerModel: Model<CustomerDocument>,
  customerId: string | Types.ObjectId,
  receiptNumber: string,
  session?: ClientSession,
  companyId?: string | null,
): Promise<void> {
  const objId =
    customerId instanceof Types.ObjectId
      ? customerId
      : new Types.ObjectId(customerId);
  const companyObjId = parseCompanyObjectId(companyId);

  await customerModel
    .updateOne(
      {
        _id: objId,
        ...(companyObjId ? { companyId: companyObjId } : {}),
        'activeDiscount.consumedInSaleNumber': receiptNumber,
      },
      {
        $set: {
          'activeDiscount.isAvailable': true,
          'activeDiscount.consumedAt': null,
          'activeDiscount.consumedInSaleNumber': null,
        },
      },
      { session },
    )
    .exec();

  await customerModel
    .updateOne(
      {
        _id: objId,
        ...(companyObjId ? { companyId: companyObjId } : {}),
        'discountHistory.consumedInSaleNumber': receiptNumber,
      },
      {
        $set: {
          'discountHistory.$.status': 'ASSIGNED',
          'discountHistory.$.consumedAt': null,
          'discountHistory.$.consumedInSaleNumber': null,
        },
      },
      { session },
    )
    .exec();
}
