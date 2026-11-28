import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { parseCompanyObjectId } from '../../../common/helpers/tenant.helper';
import {
  Product,
  ProductDocument,
} from '../../catalog/schemas/product.schema';
import { CrmService } from '../../crm/crm.service';
import {
  calculateSaleLineItem,
  hasItemLevelDiscounts,
  validateAndParseProductIds,
} from '../domain/sale-line.calculator';
import { calculateSaleTotals } from '../domain/sale-pricing.calculator';
import { PreviewSaleDto } from '../dto/sale.dto';
import { resolvePreviewCustomerDiscount } from '../helpers/sale-crm.helper';

@Injectable()
export class SalesPricingService {
  constructor(
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    private readonly crmService: CrmService,
  ) {}

  /**
   * Calcula el desglose de una venta (subtotal, descuento CRM del cliente, impuestos y total)
   * antes de cobrar en el móvil.
   */
  async previewSale(dto: PreviewSaleDto, companyId?: string | null) {
    const productIds = validateAndParseProductIds(dto.items);
    const companyObjId = parseCompanyObjectId(companyId);

    const products = await this.productModel
      .find({
        _id: { $in: productIds },
        isActive: true,
        ...(companyObjId ? { companyId: companyObjId } : {}),
      })
      .lean();

    const productMap = new Map(products.map((p) => [p._id.toString(), p]));

    let subtotalCents = 0;
    let rawTaxCents = 0;

    const lineItems = dto.items.map((reqItem) => {
      const product = productMap.get(reqItem.productId);
      if (!product) {
        throw new NotFoundException(
          `Producto ${reqItem.productId} no encontrado o inactivo`,
        );
      }

      if (product.trackInventory && product.stock < reqItem.quantity) {
        throw new BadRequestException({
          code: 'INSUFFICIENT_STOCK',
          message: `Stock insuficiente para "${product.name}". Disponible: ${product.stock}, solicitado: ${reqItem.quantity}`,
        });
      }

      const calculated = calculateSaleLineItem(reqItem, product);
      subtotalCents += calculated.lineSubtotalCents;
      rawTaxCents += calculated.lineTaxCents;

      return {
        ...calculated.saleItem,
        productId: product._id.toString(),
      };
    });

    const { customerInfo, discountPercentageApplied } =
      await resolvePreviewCustomerDiscount(dto, this.crmService, companyId);

    const hasItemDiscounts = hasItemLevelDiscounts(dto.items);
    const totals = calculateSaleTotals({
      subtotalCents,
      rawTaxCents,
      discountPercentageApplied: hasItemDiscounts
        ? 0
        : discountPercentageApplied,
    });

    if (hasItemDiscounts && discountPercentageApplied > 0) {
      totals.discountPercentageApplied = discountPercentageApplied;
    }

    return {
      customer: customerInfo,
      items: lineItems,
      ...totals,
    };
  }
}
