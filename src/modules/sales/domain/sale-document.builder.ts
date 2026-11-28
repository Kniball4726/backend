import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { CreateSaleDto } from '../dto/sale.dto';
import { SaleCustomerResolution } from '../helpers/sale-crm.helper';
import { SaleLineRecord } from './sale-line.calculator';
import { SalePricingResult } from './sale-pricing.calculator';

export function resolveIdempotencyKey(
  headerIdempotencyKey?: string,
  dtoIdempotencyKey?: string,
): string {
  const key = (headerIdempotencyKey || dtoIdempotencyKey || '').trim();
  if (!key || key.length < 8) {
    throw new BadRequestException({
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      message:
        'Debes enviar el header "Idempotency-Key" (o propiedad idempotencyKey) con un UUID único para proteger el cobro móvil.',
    });
  }
  return key;
}

export function buildNewSaleDocument(params: {
  saleId: Types.ObjectId;
  companyObjId?: Types.ObjectId | null;
  branch?: 'LOCALES' | 'CARRERAS';
  receiptNumber: string;
  idempotencyKey: string;
  cashierObjId: Types.ObjectId;
  registerObjId: Types.ObjectId | null;
  customer: SaleCustomerResolution;
  saleItems: SaleLineRecord[];
  totals: SalePricingResult;
  dto: CreateSaleDto;
}) {
  const {
    saleId,
    companyObjId,
    branch,
    receiptNumber,
    idempotencyKey,
    cashierObjId,
    registerObjId,
    customer,
    saleItems,
    totals,
    dto,
  } = params;

  return {
    _id: saleId,
    ...(companyObjId ? { companyId: companyObjId } : {}),
    branch: branch === 'CARRERAS' ? ('CARRERAS' as const) : ('LOCALES' as const),
    receiptNumber,
    idempotencyKey,
    cashierId: cashierObjId,
    registerId: registerObjId,
    customerId: customer.customerObjId,
    customerSnapshot: customer.customerSnapshot,
    items: saleItems,
    subtotalCents: totals.subtotalCents,
    discountPercentageApplied: customer.discountPercentageApplied,
    discountCents: totals.discountCents,
    taxCents: totals.taxCents,
    totalCents: totals.totalCents,
    payments: dto.payments.map((p) => ({
      method: p.method,
      amountCents: p.amountCents,
      reference: p.reference ?? null,
    })),
    status: 'COMPLETED' as const,
    deviceTimestamp: dto.deviceTimestamp
      ? new Date(dto.deviceTimestamp)
      : new Date(),
  };
}
