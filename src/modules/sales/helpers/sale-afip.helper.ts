import {
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Model } from 'mongoose';
import {
  AuthenticatedUser,
  UserRole,
} from '../../../common/enums/role.enum';
import { parseObjectIdOrThrow } from '../../../common/helpers/mongo.helper';
import {
  applyTenantFilter,
  assertSameTenant,
  resolveScopedCompanyId,
} from '../../../common/helpers/tenant.helper';
import { AfipInvoiceService } from '../../afip/services/afip-invoice.service';
import { SaleDocument } from '../schemas/sale.schema';

export interface SaleAfipEmitOptions {
  emitAfip?: boolean;
  cbteTipoOverride?: number;
  docTipo?: number;
  docNro?: string;
  condicionIva?: string;
}

/**
 * Intenta emitir la factura electrónica AFIP fuera de la transacción de venta.
 * Si AFIP falla o rechaza, conserva la venta intacta y devuelve el mensaje de error.
 */
export async function tryEmitAfipAfterSale(params: {
  createdSaleDoc: Record<string, unknown> | null;
  afipInvoiceService?: AfipInvoiceService;
  fiscal?: SaleAfipEmitOptions;
  companyId?: string | null;
  logger: Logger;
}): Promise<string | null> {
  const { createdSaleDoc, afipInvoiceService, fiscal, companyId, logger } =
    params;

  if (!createdSaleDoc || !afipInvoiceService || fiscal?.emitAfip === false) {
    return null;
  }

  try {
    const afipEnabled = await afipInvoiceService.isAfipEnabled(companyId);
    if (!afipEnabled) {
      return null;
    }

    const saleIdStr = String(createdSaleDoc._id);
    const afipInvoice = await afipInvoiceService.emitElectronicInvoiceForSale(
      saleIdStr,
      {
        companyId,
        cbteTipoOverride: fiscal?.cbteTipoOverride,
        docTipo: fiscal?.docTipo,
        docNro: fiscal?.docNro,
        condicionIva: fiscal?.condicionIva,
      },
    );

    if (afipInvoice) {
      createdSaleDoc.afipInvoice = afipInvoice;
    }

    return null;
  } catch (err: unknown) {
    const afipError =
      err instanceof Error
        ? err.message
        : 'Error inesperado al emitir factura electrónica AFIP.';
    logger.error(
      `Venta ${String(createdSaleDoc.receiptNumber || createdSaleDoc._id)} guardada, pero falló AFIP: ${afipError}`,
    );
    return afipError;
  }
}

/**
 * Valida propiedad del cajero, estado de la venta y emite/reintenta
 * el comprobante electrónico AFIP para una venta ya registrada.
 */
export async function emitAfipInvoiceForExistingSale(params: {
  saleId: string;
  actor: AuthenticatedUser;
  saleModel: Model<SaleDocument>;
  afipInvoiceService?: AfipInvoiceService;
  options?: {
    cbteTipoOverride?: number;
    docTipo?: number;
    docNro?: string;
    condicionIva?: string;
  };
}) {
  const { saleId, actor, saleModel, afipInvoiceService, options } = params;

  if (!afipInvoiceService) {
    throw new ServiceUnavailableException(
      'Servicio de facturación AFIP no inicializado.',
    );
  }

  const saleObjectId = parseObjectIdOrThrow(saleId, 'ID de venta inválido');

  const saleFilter: Record<string, unknown> = { _id: saleObjectId };
  applyTenantFilter(saleFilter, resolveScopedCompanyId(actor));
  const sale = await saleModel.findOne(saleFilter).lean();
  if (!sale) {
    throw new NotFoundException('Venta no encontrada');
  }
  assertSameTenant(
    sale.companyId,
    actor,
    'No tienes permiso para emitir comprobantes fiscales de otra empresa.',
  );
  if (
    actor.role === UserRole.CASHIER &&
    sale.cashierId.toString() !== actor.sub
  ) {
    throw new ForbiddenException(
      'Solo puedes emitir comprobantes fiscales sobre tus propias ventas.',
    );
  }
  if (sale.status === 'CANCELLED') {
    throw new BadRequestException(
      'No se puede emitir factura fiscal sobre una venta anulada.',
    );
  }

  return afipInvoiceService.emitElectronicInvoiceForSale(saleId, {
    ...options,
    companyId: actor.companyId ?? null,
  });
}

/**
 * Emite automáticamente Nota de Crédito AFIP tras anular una venta con factura fiscal previa.
 * Si AFIP falla, conserva la anulación local y devuelve el error para reintento manual.
 */
export async function tryEmitAfipCreditNoteAfterCancel(params: {
  cancelledSaleDoc: Record<string, unknown> | null;
  afipInvoiceService?: AfipInvoiceService;
  companyId?: string | null;
  logger: Logger;
}): Promise<string | null> {
  const { cancelledSaleDoc, afipInvoiceService, companyId, logger } = params;
  if (
    !cancelledSaleDoc ||
    !cancelledSaleDoc.afipInvoice ||
    !afipInvoiceService
  ) {
    return null;
  }

  try {
    const enabled = await afipInvoiceService.isAfipEnabled(companyId);
    if (!enabled) return null;

    const creditNote = await afipInvoiceService.emitCreditNoteForSale(
      String(cancelledSaleDoc._id),
      { companyId },
    );
    if (creditNote) {
      cancelledSaleDoc.afipCreditNote = creditNote;
    }
    return null;
  } catch (err: unknown) {
    const errMsg =
      err instanceof Error
        ? err.message
        : 'Error inesperado al emitir Nota de Crédito AFIP.';
    logger.error(
      `Venta ${String(cancelledSaleDoc.receiptNumber || cancelledSaleDoc._id)} anulada, pero falló Nota de Crédito AFIP: ${errMsg}`,
    );
    return errMsg;
  }
}

export async function emitAfipCreditNoteForExistingSale(params: {
  saleId: string;
  actor: AuthenticatedUser;
  saleModel: Model<SaleDocument>;
  afipInvoiceService?: AfipInvoiceService;
}) {
  const { saleId, actor, saleModel, afipInvoiceService } = params;
  if (!afipInvoiceService) {
    throw new ServiceUnavailableException(
      'Servicio de facturación AFIP no inicializado.',
    );
  }
  const saleObjectId = parseObjectIdOrThrow(saleId, 'ID de venta inválido');
  const saleFilter: Record<string, unknown> = { _id: saleObjectId };
  applyTenantFilter(saleFilter, resolveScopedCompanyId(actor));
  const sale = await saleModel.findOne(saleFilter).lean();
  if (!sale) {
    throw new NotFoundException('Venta no encontrada');
  }
  assertSameTenant(
    sale.companyId,
    actor,
    'No tienes permiso para emitir notas de crédito de otra empresa.',
  );
  if (!sale.afipInvoice) {
    throw new BadRequestException(
      'Esta venta no tiene una factura AFIP previa para asociar una Nota de Crédito.',
    );
  }
  if (sale.status !== 'CANCELLED') {
    throw new BadRequestException(
      'Debes anular la venta antes de emitir su Nota de Crédito AFIP.',
    );
  }

  return afipInvoiceService.emitCreditNoteForSale(saleId, {
    companyId: actor.companyId ?? (sale.companyId ? sale.companyId.toString() : null),
  });
}
