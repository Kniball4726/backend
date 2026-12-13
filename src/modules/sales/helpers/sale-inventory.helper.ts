import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClientSession, Model, Types } from 'mongoose';
import { ProductDocument } from '../../catalog/schemas/product.schema';
import {
  calculateSaleLineItem,
  SaleLineItemInput,
  SaleLineRecord,
} from '../domain/sale-line.calculator';
import { SaleDocument } from '../schemas/sale.schema';

export interface SaleInventoryMovementInput {
  companyId?: Types.ObjectId | null;
  productId: Types.ObjectId;
  userId: Types.ObjectId;
  type: 'SALE' | 'RETURN';
  quantityDelta: number;
  previousStock: number;
  newStock: number;
  referenceId: Types.ObjectId;
  notes: string;
}

export interface DeductCartStockResult {
  subtotalCents: number;
  rawTaxCents: number;
  saleItems: SaleLineRecord[];
  inventoryMovements: SaleInventoryMovementInput[];
}

/**
 * Carga en lote los productos del carrito (sin N+1), descuenta stock atómicamente
 * dentro de la transacción y construye las líneas de venta y movimientos de Kardex.
 */
export async function deductCartStockAndBuildLines(params: {
  productModel: Model<ProductDocument>;
  productObjectIds: Types.ObjectId[];
  items: SaleLineItemInput[];
  cashierObjId: Types.ObjectId;
  companyObjId?: Types.ObjectId | null;
  saleId: Types.ObjectId;
  receiptNumber: string;
  session: ClientSession;
}): Promise<DeductCartStockResult> {
  const {
    productModel,
    productObjectIds,
    items,
    cashierObjId,
    companyObjId,
    saleId,
    receiptNumber,
    session,
  } = params;

  const productsInCart = await productModel
    .find({
      _id: { $in: productObjectIds },
      isActive: true,
      ...(companyObjId ? { companyId: companyObjId } : {}),
    })
    .session(session)
    .exec();

  const productMap = new Map(
    productsInCart.map((product) => [product._id.toString(), product]),
  );

  let subtotalCents = 0;
  let rawTaxCents = 0;
  const saleItems: SaleLineRecord[] = [];
  const inventoryMovements: SaleInventoryMovementInput[] = [];

  for (const reqItem of items) {
    const product = productMap.get(reqItem.productId);
    if (!product) {
      throw new NotFoundException(
        `Producto ${reqItem.productId} no encontrado o inactivo`,
      );
    }

    if (product.trackInventory) {
      const updatedProduct = await productModel
        .findOneAndUpdate(
          {
            _id: product._id,
            stock: { $gte: reqItem.quantity },
            ...(companyObjId ? { companyId: companyObjId } : {}),
          },
          {
            $inc: { stock: -reqItem.quantity },
          },
          { returnDocument: 'after', session },
        )
        .exec();

      if (!updatedProduct) {
        throw new BadRequestException({
          code: 'INSUFFICIENT_STOCK',
          message: `Stock insuficiente para "${product.name}". Disponible: ${product.stock}, solicitado: ${reqItem.quantity}`,
        });
      }

      const previousStock = updatedProduct.stock + reqItem.quantity;
      inventoryMovements.push({
        ...(companyObjId ? { companyId: companyObjId } : {}),
        productId: product._id,
        userId: cashierObjId,
        type: 'SALE',
        quantityDelta: -reqItem.quantity,
        previousStock,
        newStock: updatedProduct.stock,
        referenceId: saleId,
        notes: `Venta POS ${receiptNumber}`,
      });
    }

    const calculated = calculateSaleLineItem(reqItem, product);
    subtotalCents += calculated.lineSubtotalCents;
    rawTaxCents += calculated.lineTaxCents;
    saleItems.push(calculated.saleItem);
  }

  return {
    subtotalCents,
    rawTaxCents,
    saleItems,
    inventoryMovements,
  };
}

/**
 * Restaura atómicamente el stock de los productos inventariables de una venta anulada
 * y construye los movimientos de Kardex de tipo RETURN.
 */
export async function restoreSaleStockAndBuildReturns(params: {
  productModel: Model<ProductDocument>;
  sale: Pick<SaleDocument, '_id' | 'receiptNumber' | 'items'> & {
    companyId?: Types.ObjectId | null;
  };
  actorObjId: Types.ObjectId;
  reason?: string;
  session: ClientSession;
}): Promise<SaleInventoryMovementInput[]> {
  const { productModel, sale, actorObjId, reason, session } = params;
  const returnMovements: SaleInventoryMovementInput[] = [];

  for (const item of sale.items) {
    const updatedProd = await productModel
      .findOneAndUpdate(
        {
          _id: item.productId,
          trackInventory: true,
          ...(sale.companyId ? { companyId: sale.companyId } : {}),
        },
        { $inc: { stock: item.quantity } },
        { returnDocument: 'after', session },
      )
      .exec();

    if (updatedProd) {
      returnMovements.push({
        ...(sale.companyId ? { companyId: sale.companyId } : {}),
        productId: item.productId,
        userId: actorObjId,
        type: 'RETURN',
        quantityDelta: item.quantity,
        previousStock: updatedProd.stock - item.quantity,
        newStock: updatedProd.stock,
        referenceId: sale._id,
        notes: `Anulación de venta ${sale.receiptNumber}${reason ? ` (${reason})` : ''}`,
      });
    }
  }

  return returnMovements;
}
