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

  const sale = await saleModel.findOne({ _id: saleObjectId }).lean();
  if (!sale) {
    throw new NotFoundException('Venta no encontrada');
  }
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
