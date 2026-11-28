import { BadRequestException } from '@nestjs/common';
import { ClientSession, Types } from 'mongoose';
import { CrmService } from '../../crm/crm.service';
import { resolveCartDiscountPercentage } from '../domain/sale-line.calculator';
import { CreateSaleDto, PreviewSaleDto } from '../dto/sale.dto';

export interface PreviewCustomerInfo {
  id: string;
  fullName: string;
  email: string;
  discountPercentageAvailable: number;
}

export interface SaleCustomerResolution {
  customerObjId: Types.ObjectId | null;
  customerSnapshot: {
    fullName: string;
    email: string;
    discountPercentageApplied: number;
  } | null;
  discountPercentageApplied: number;
}

/**
 * Resuelve información del cliente CRM y porcentaje de descuento aplicable para cotización (preview).
 */
export async function resolvePreviewCustomerDiscount(
  dto: PreviewSaleDto,
  crmService: CrmService,
  companyId?: string | null,
): Promise<{
  customerInfo: PreviewCustomerInfo | null;
  discountPercentageApplied: number;
}> {
  let discountPercentageApplied = resolveCartDiscountPercentage(
    dto.discountPercentage,
  );
  let customerInfo: PreviewCustomerInfo | null = null;

  if (dto.customerId) {
    const customer = await crmService.findById(dto.customerId, companyId);
    const availablePct = customer.activeDiscount?.isAvailable
      ? customer.activeDiscount.percentage
      : 0;

    customerInfo = {
      id: customer._id.toString(),
      fullName: customer.fullName,
      email: customer.email,
      discountPercentageAvailable: availablePct,
    };

    if (dto.applyCustomerDiscount) {
      if (!customer.activeDiscount?.isAvailable || availablePct <= 0) {
        throw new BadRequestException({
          code: 'CUSTOMER_DISCOUNT_UNAVAILABLE',
          message:
            'El cliente seleccionado no tiene un descuento vigente disponible en el CRM.',
        });
      }
      discountPercentageApplied = availablePct;
    }
  }

  return { customerInfo, discountPercentageApplied };
}

/**
 * Resuelve cliente CRM y consume su descuento de un solo uso dentro de la transacción de venta.
 */
export async function resolveSaleCustomerInTransaction(params: {
  dto: CreateSaleDto;
  receiptNumber: string;
  crmService: CrmService;
  session: ClientSession;
  companyId?: string | null;
}): Promise<SaleCustomerResolution> {
  const { dto, receiptNumber, crmService, session, companyId } = params;

  let customerObjId: Types.ObjectId | null = null;
  let customerSnapshot: SaleCustomerResolution['customerSnapshot'] = null;
  let discountPercentageApplied = resolveCartDiscountPercentage(
    dto.discountPercentage,
  );

  if (dto.customerId) {
    if (dto.applyCustomerDiscount) {
      const consumed = await crmService.consumeCustomerDiscountInTransaction(
        dto.customerId,
        receiptNumber,
        session,
        companyId,
      );
      customerObjId = consumed.customerId;
      discountPercentageApplied = consumed.discountPercentage;
      customerSnapshot = {
        fullName: consumed.fullName,
        email: consumed.email,
        discountPercentageApplied: consumed.discountPercentage,
      };
    } else {
      const customer = await crmService.findById(dto.customerId, companyId);
      customerObjId = new Types.ObjectId(customer._id.toString());
      customerSnapshot = {
        fullName: customer.fullName,
        email: customer.email,
        discountPercentageApplied: 0,
      };
    }
  } else if (dto.applyCustomerDiscount) {
    throw new BadRequestException(
      'Para aplicar un descuento del CRM debes indicar el customerId del cliente.',
    );
  }

  return { customerObjId, customerSnapshot, discountPercentageApplied };
}
