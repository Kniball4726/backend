import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { parseObjectIdOrThrow } from '../../../common/helpers/mongo.helper';

export interface SaleLineItemInput {
  productId: string;
  quantity: number;
  customPriceCents?: number;
  discountPercentage?: number;
}

export interface SaleLineProductRef {
  _id: Types.ObjectId;
  sku: string;
  name: string;
  priceCents: number;
  taxRateBasisPoints: number;
}

export interface SaleLineRecord {
  productId: Types.ObjectId;
  sku: string;
  name: string;
  quantity: number;
  unitPriceCents: number;
  taxRateBasisPoints: number;
  lineSubtotalCents: number;
}

export interface CalculatedSaleLine {
  saleItem: SaleLineRecord;
  lineSubtotalCents: number;
  lineTaxCents: number;
}

/**
 * Valida y convierte los IDs de producto del carrito a ObjectId de MongoDB.
 */
export function validateAndParseProductIds(
  items: ReadonlyArray<{ productId: string }>,
): Types.ObjectId[] {
  return items.map((item) =>
    parseObjectIdOrThrow(
      item.productId,
      `ID de producto inválido: ${item.productId}`,
    ),
  );
}

/**
 * Normaliza un porcentaje de descuento al rango seguro [0, 100].
 */
export function resolveCartDiscountPercentage(
  discountPercentage?: number,
): number {
  return typeof discountPercentage === 'number' && discountPercentage >= 0
    ? Math.min(100, discountPercentage)
    : 0;
}

/**
 * Calcula precio unitario efectivo, subtotal de línea e impuesto bruto en centavos
 * para un ítem de venta (compartido entre previewSale y createSale).
 */
export function calculateSaleLineItem(
  reqItem: SaleLineItemInput,
  product: SaleLineProductRef,
): CalculatedSaleLine {
  const basePriceCents =
    typeof reqItem.customPriceCents === 'number' &&
    reqItem.customPriceCents >= 0
      ? reqItem.customPriceCents
      : product.priceCents;

  const itemDiscountPct = resolveCartDiscountPercentage(
    reqItem.discountPercentage,
  );

  const unitPriceCents = Math.round(
    basePriceCents * (1 - itemDiscountPct / 100),
  );
  const lineSubtotalCents = Math.round(unitPriceCents * reqItem.quantity);
  const lineTaxCents = Math.round(
    (lineSubtotalCents * product.taxRateBasisPoints) / 10000,
  );

  return {
    saleItem: {
      productId: product._id,
      sku: product.sku,
      name: product.name,
      quantity: reqItem.quantity,
      unitPriceCents,
      taxRateBasisPoints: product.taxRateBasisPoints,
      lineSubtotalCents,
    },
    lineSubtotalCents,
    lineTaxCents,
  };
}

/**
 * Determina si al menos un ítem del carrito posee descuento individual.
 */
export function hasItemLevelDiscounts(
  items: ReadonlyArray<{ discountPercentage?: number }>,
): boolean {
  return items.some(
    (item) =>
      typeof item.discountPercentage === 'number' &&
      item.discountPercentage > 0,
  );
}

/**
 * Verifica que los pagos recibidos cubran el total final de la venta y devuelve el total pagado.
 */
export function assertSufficientPayment(params: {
  payments: ReadonlyArray<{ amountCents: number }>;
  subtotalCents: number;
  discountPercentageApplied: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
}): number {
  const {
    payments,
    subtotalCents,
    discountPercentageApplied,
    discountCents,
    taxCents,
    totalCents,
  } = params;

  const totalPaidCents = payments.reduce((sum, p) => sum + p.amountCents, 0);

  if (totalPaidCents < totalCents) {
    throw new BadRequestException({
      code: 'INSUFFICIENT_PAYMENT',
      message: `El monto pagado (${totalPaidCents} centavos) es menor al total de la venta con descuento (${totalCents} centavos).`,
      details: {
        subtotalCents,
        discountPercentageApplied,
        discountCents,
        taxCents,
        totalCents,
        totalPaidCents,
      },
    });
  }

  return totalPaidCents;
}
