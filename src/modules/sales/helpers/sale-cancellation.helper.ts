import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Connection, Model, Types } from 'mongoose';
import { parseObjectIdOrThrow } from '../../../common/helpers/mongo.helper';
import { ProductDocument } from '../../catalog/schemas/product.schema';
import { CrmService } from '../../crm/crm.service';
import { InventoryMovementDocument } from '../../inventory/schemas/inventory-movement.schema';
import { MasterService } from '../../master/master.service';
import { TreasuryService } from '../../treasury/treasury.service';
import { CancelSaleDto } from '../dto/sale.dto';
import { SaleDocument } from '../schemas/sale.schema';
import { restoreSaleStockAndBuildReturns } from './sale-inventory.helper';

/**
 * Ejecuta la anulación ACID de una venta: devuelve el stock al Kardex (RETURN),
 * restaura el descuento CRM de 1 uso (si se utilizó) y descuenta el saldo de Caja.
 */
export async function executeSaleCancellation(params: {
  saleId: string;
  dto: CancelSaleDto;
  actorId: string;
  connection: Connection;
  saleModel: Model<SaleDocument>;
  productModel: Model<ProductDocument>;
  movementModel: Model<InventoryMovementDocument>;
  crmService: CrmService;
  treasuryService?: TreasuryService;
  masterService?: MasterService;
}) {
  const {
    saleId,
    dto,
    actorId,
    connection,
    saleModel,
    productModel,
    movementModel,
    crmService,
    treasuryService,
    masterService,
  } = params;

  const saleObjectId = parseObjectIdOrThrow(saleId, 'ID de venta inválido');

  const session = await connection.startSession();
  try {
    let cancelledDoc: Record<string, unknown> | null = null;

    await session.withTransaction(async () => {
      const sale = await saleModel
        .findOne({ _id: saleObjectId })
        .session(session)
        .exec();

      if (!sale) {
        throw new NotFoundException('Venta no encontrada');
      }

      if (sale.status === 'CANCELLED') {
        throw new BadRequestException('Esta venta ya se encuentra anulada');
      }

      const actorObjId = Types.ObjectId.isValid(actorId)
        ? new Types.ObjectId(actorId)
        : sale.cashierId;

      const returnMovements = await restoreSaleStockAndBuildReturns({
        productModel,
        sale,
        actorObjId,
        reason: dto.reason,
        session,
      });

      if (returnMovements.length > 0) {
        await movementModel.insertMany(returnMovements, { session });
      }

      if (sale.customerId && sale.discountPercentageApplied > 0) {
        await crmService.restoreCustomerDiscountInTransaction(
          sale.customerId,
          sale.receiptNumber,
          session,
        );
      }

      sale.status = 'CANCELLED';
      await sale.save({ session });

      await treasuryService?.adjustOpenRegisterBalanceInTransaction(
        -sale.totalCents,
        sale.cashierId.toString(),
        'LOCALES',
        session,
      );

      cancelledDoc = sale.toObject() as unknown as Record<string, unknown>;
    });

    if (cancelledDoc) {
      void masterService?.dispatchWebhookEvent('sale.cancelled', cancelledDoc);
    }

    return {
      cancelled: true,
      sale: cancelledDoc,
    };
  } finally {
    await session.endSession();
  }
}
