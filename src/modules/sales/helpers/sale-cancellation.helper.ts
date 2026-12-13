import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Connection, Model, Types } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import { parseObjectIdOrThrow } from '../../../common/helpers/mongo.helper';
import {
  applyTenantFilter,
  assertSameTenant,
  computeNetCashDrawerCents,
  resolveScopedCompanyId,
} from '../../../common/helpers/tenant.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { ProductDocument } from '../../catalog/schemas/product.schema';
import { CrmService } from '../../crm/crm.service';
import { InventoryMovementDocument } from '../../inventory/schemas/inventory-movement.schema';
import { MasterService } from '../../master/master.service';
import { TreasuryService } from '../../treasury/treasury.service';
import { CancelSaleDto } from '../dto/sale.dto';
import { SaleDocument } from '../schemas/sale.schema';
import { restoreSaleStockAndBuildReturns } from './sale-inventory.helper';

async function resolveSaleBranchForCancellation(
  connection: Connection,
  sale: SaleDocument,
): Promise<string> {
  if (sale.branch) {
    return String(sale.branch).toUpperCase();
  }
  if (connection?.db) {
    if (sale.registerId) {
      const reg = await connection.db
        .collection(COLLECTION_NAMES.CASH_REGISTERS)
        .findOne({ _id: sale.registerId }, { projection: { branch: 1 } });
      if (reg?.branch) return String(reg.branch).toUpperCase();
    }
    if (sale.cashierId) {
      const cashier = await connection.db
        .collection(COLLECTION_NAMES.USERS)
        .findOne({ _id: sale.cashierId }, { projection: { branch: 1 } });
      if (cashier?.branch) return String(cashier.branch).toUpperCase();
    }
  }
  return 'LOCALES';
}

/**
 * Ejecuta la anulación ACID de una venta: devuelve el stock al Kardex (RETURN),
 * restaura el descuento CRM de 1 uso (si se utilizó) y descuenta del cajón SOLO
 * el efectivo neto correspondiente a la sucursal real de la venta.
 */
export async function executeSaleCancellation(params: {
  saleId: string;
  dto: CancelSaleDto;
  actorId: string;
  actor?: AuthenticatedUser;
  connection: Connection;
  saleModel: Model<SaleDocument>;
  productModel: Model<ProductDocument>;
  movementModel: Model<InventoryMovementDocument>;
  crmService: CrmService;
  treasuryService?: TreasuryService;
  masterService?: MasterService;
}): Promise<{ cancelled: boolean; sale: Record<string, unknown> | null }> {
  const {
    saleId,
    dto,
    actorId,
    actor,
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
      const saleFilter: Record<string, unknown> = { _id: saleObjectId };
      applyTenantFilter(saleFilter, resolveScopedCompanyId(actor));
      const sale = await saleModel
        .findOne(saleFilter)
        .session(session)
        .exec();

      if (!sale) {
        throw new NotFoundException('Venta no encontrada');
      }

      assertSameTenant(
        sale.companyId,
        actor,
        'No tienes permiso para anular ventas de otra empresa.',
      );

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
          sale.companyId ? String(sale.companyId) : null,
        );
      }

      sale.status = 'CANCELLED';
      await sale.save({ session });

      const saleBranch = await resolveSaleBranchForCancellation(
        connection,
        sale,
      );
      const netCashToRevertCents = computeNetCashDrawerCents(
        sale.payments,
        sale.totalCents,
      );
      if (netCashToRevertCents > 0) {
        await treasuryService?.adjustOpenRegisterBalanceInTransaction(
          -netCashToRevertCents,
          sale.cashierId.toString(),
          saleBranch,
          session,
          sale.companyId ? sale.companyId.toString() : null,
        );
      }

      cancelledDoc = sale.toObject() as unknown as Record<string, unknown>;
    });

    const cancelledRecord = cancelledDoc as Record<string, unknown> | null;
    if (cancelledRecord) {
      const eventCompanyId = cancelledRecord.companyId
        ? String(cancelledRecord.companyId)
        : actor?.companyId ?? null;
      void masterService?.dispatchWebhookEvent(
        'sale.cancelled',
        cancelledRecord,
        eventCompanyId,
      );
      if (actor) {
        void masterService?.recordAuditLog({
          action: 'SALE_CANCELLED',
          actor,
          targetCollection: COLLECTION_NAMES.SALES,
          targetId: saleId,
          companyId: eventCompanyId,
          metadata: {
            receiptNumber: cancelledRecord.receiptNumber ?? null,
            reason: dto.reason ?? null,
          },
        });
      }
    }

    return {
      cancelled: true,
      sale: cancelledRecord,
    };
  } finally {
    await session.endSession();
  }
}
