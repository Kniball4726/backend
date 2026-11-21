import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const SaleItemInputSchema = z.object({
  productId: z.string().min(1, 'ID de producto obligatorio'),
  quantity: z.number().positive('La cantidad debe ser mayor a 0'),
  customPriceCents: z.number().int().min(0).optional(),
  discountPercentage: z.number().min(0).max(100).optional(),
});

export const SalePaymentInputSchema = z.object({
  method: z.enum(['CASH', 'CARD', 'TRANSFER']),
  amountCents: z.number().int().min(0),
  reference: z.string().trim().nullish().default(null),
});

export const PreviewSaleSchema = z.object({
  items: z
    .array(SaleItemInputSchema)
    .min(1, 'La venta debe contener al menos un producto'),
  customerId: z.string().nullish(),
  applyCustomerDiscount: z.boolean().default(false),
  discountPercentage: z.number().min(0).max(100).optional(),
});

export class PreviewSaleDto extends createZodDto(PreviewSaleSchema) {}

export const FiscalInvoiceOptionsSchema = z.object({
  emitAfip: z.boolean().optional(),
  cbteTipoOverride: z.number().int().min(1).max(99).optional(),
  docTipo: z.number().int().min(1).max(99).optional(),
  docNro: z.string().trim().max(20).optional(),
  condicionIva: z.string().trim().max(60).optional(),
});

export class EmitSaleAfipDto extends createZodDto(FiscalInvoiceOptionsSchema) {}

export const CreateSaleSchema = PreviewSaleSchema.extend({
  idempotencyKey: z
    .string()
    .min(8, 'Se requiere un idempotencyKey único (ej. UUIDv4)')
    .optional(),
  payments: z
    .array(SalePaymentInputSchema)
    .min(1, 'Se requiere al menos un método de pago'),
  deviceTimestamp: z.string().datetime().optional(),
  fiscal: FiscalInvoiceOptionsSchema.optional(),
});

export class CreateSaleDto extends createZodDto(CreateSaleSchema) {}

export const CancelSaleSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});

export class CancelSaleDto extends createZodDto(CancelSaleSchema) {}
