import { ServiceUnavailableException } from '@nestjs/common';
import { ClientSession, Connection, Model, Types } from 'mongoose';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { ProductDocument } from '../../catalog/schemas/product.schema';
import { CrmService } from '../../crm/crm.service';
import { InventoryMovementDocument } from '../../inventory/schemas/inventory-movement.schema';
import { MasterService } from '../../master/master.service';
import { TreasuryService } from '../../treasury/treasury.service';
import {
  buildNewSaleDocument,
  resolveIdempotencyKey,
} from '../domain/sale-document.builder';
import {
  assertSufficientPayment,
  hasItemLevelDiscounts,
} from '../domain/sale-line.calculator';
import {
  calculateSaleTotals,
  generateReceiptNumber,
} from '../domain/sale-pricing.calculator';
import { CreateSaleDto } from '../dto/sale.dto';
import { SaleDocument } from '../schemas/sale.schema';
import { resolveSaleCustomerInTransaction } from './sale-crm.helper';
import { deductCartStockAndBuildLines } from './sale-inventory.helper';

export { buildNewSaleDocument, resolveIdempotencyKey };

export async function assertPosOperational(
  masterService?: MasterService,
): Promise<void> {
  if (!masterService) {
    return;
  }
  const settings = await masterService.getSettings();
  if (settings.maintenanceMode?.posPaused) {
    throw new ServiceUnavailableException({
      code: 'POS_PAUSED_BY_MASTER',
      message:
        settings.maintenanceMode.reason ||
        'El Punto de Venta se encuentra temporalmente en pausa por inventario/mantenimiento dispuesto por el usuario MASTER.',
    });
  }
}

export async function findOpenRegisterId(
  connection: Connection,
  cashierId: string,
  cashierObjId: Types.ObjectId,
  assignedBranch: string,
): Promise<Types.ObjectId | null> {
  if (!connection?.db || !Types.ObjectId.isValid(cashierId)) {
    return null;
  }
  const openReg = await connection.db
    .collection(COLLECTION_NAMES.CASH_REGISTERS)
    .findOne({
      userId: cashierObjId,
      branch: assignedBranch.toUpperCase(),
      boxType: 'Ventas Sucursal',
      status: 'ABIERTA',
    });
  return openReg ? (openReg._id as Types.ObjectId) : null;
}

export async function persistSaleInTransaction(params: {
  dto: CreateSaleDto;
  cashierId: string;
  idempotencyKey: string;
  assignedBranch: string;
  productObjectIds: Types.ObjectId[];
  session: ClientSession;
  connection: Connection;
  saleModel: Model<SaleDocument>;
  productModel: Model<ProductDocument>;
  movementModel: Model<InventoryMovementDocument>;
  crmService: CrmService;
  treasuryService?: TreasuryService;
}): Promise<Record<string, unknown>> {
  const {
    dto,
    cashierId,
    idempotencyKey,
    assignedBranch,
    productObjectIds,
    session,
    connection,
    saleModel,
    productModel,
    movementModel,
    crmService,
    treasuryService,
  } = params;

  const insideExisting = await saleModel
    .findOne({ idempotencyKey })
    .session(session)
    .lean();
  if (insideExisting) {
    return insideExisting as unknown as Record<string, unknown>;
  }

  const receiptNumber = generateReceiptNumber();
  const cashierObjId = new Types.ObjectId(cashierId);
  const saleId = new Types.ObjectId();

  const { subtotalCents, rawTaxCents, saleItems, inventoryMovements } =
    await deductCartStockAndBuildLines({
      productModel,
      productObjectIds,
      items: dto.items,
      cashierObjId,
      saleId,
      receiptNumber,
      session,
    });

  const customer = await resolveSaleCustomerInTransaction({
    dto,
    receiptNumber,
    crmService,
    session,
  });

  const totals = calculateSaleTotals({
    subtotalCents,
    rawTaxCents,
    discountPercentageApplied: hasItemLevelDiscounts(dto.items)
      ? 0
      : customer.discountPercentageApplied,
  });

  const totalPaidCents = assertSufficientPayment({
    payments: dto.payments,
    subtotalCents,
    discountPercentageApplied: customer.discountPercentageApplied,
    discountCents: totals.discountCents,
    taxCents: totals.taxCents,
    totalCents: totals.totalCents,
  });

  if (inventoryMovements.length > 0) {
    await movementModel.insertMany(inventoryMovements, { session });
  }

  const registerObjId = await findOpenRegisterId(
    connection,
    cashierId,
    cashierObjId,
    assignedBranch,
  );

  const [createdSale] = await saleModel.create(
    [
      buildNewSaleDocument({
        saleId,
        receiptNumber,
        idempotencyKey,
        cashierObjId,
        registerObjId,
        customer,
        saleItems,
        totals,
        dto,
      }),
    ],
    { session },
  );

  await treasuryService?.adjustOpenRegisterBalanceInTransaction(
    totals.totalCents,
    cashierId,
    assignedBranch,
    session,
  );

  return {
    ...createdSale.toObject(),
    changeDueCents: totalPaidCents - totals.totalCents,
  };
}
