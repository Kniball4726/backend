import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import { UserRole } from '../../common/enums/role.enum';
import {
  applyTenantFilter,
  parseCompanyObjectId,
} from '../../common/helpers/tenant.helper';
import {
  Product,
  ProductDocument,
} from '../catalog/schemas/product.schema';
import { AuditService } from '../master/services/audit.service';
import { AdjustStockDto } from './dto/inventory.dto';
import {
  InventoryMovement,
  InventoryMovementDocument,
} from './schemas/inventory-movement.schema';

@Injectable()
export class InventoryService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(InventoryMovement.name)
    private readonly movementModel: Model<InventoryMovementDocument>,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  async adjustStock(
    dto: AdjustStockDto,
    userId: string,
    companyId?: string | null,
  ) {
    if (!Types.ObjectId.isValid(dto.productId)) {
      throw new BadRequestException('ID de producto inválido');
    }

    const companyObjId = parseCompanyObjectId(companyId);
    const session = await this.connection.startSession();
    try {
      let result: Record<string, unknown> = {};

      await session.withTransaction(async () => {
        const productQuery = companyObjId
          ? this.productModel.findOne({
              _id: new Types.ObjectId(dto.productId),
              companyId: companyObjId,
            })
          : this.productModel.findById(dto.productId);
        const product = await productQuery.session(session).exec();

        if (!product) {
          throw new NotFoundException('Producto no encontrado');
        }

        const previousStock = product.stock;
        const newStock = previousStock + dto.quantityDelta;

        if (newStock < 0) {
          throw new BadRequestException({
            code: 'NEGATIVE_STOCK_NOT_ALLOWED',
            message: `Stock insuficiente para realizar el ajuste. Stock actual: ${previousStock}`,
          });
        }

        product.stock = newStock;
        await product.save({ session });

        const [movement] = await this.movementModel.create(
          [
            {
              ...(companyObjId ? { companyId: companyObjId } : {}),
              productId: product._id,
              userId: new Types.ObjectId(userId),
              type: dto.type,
              quantityDelta: dto.quantityDelta,
              previousStock,
              newStock,
              referenceId: null,
              notes: dto.notes ?? null,
            },
          ],
          { session },
        );

        result = {
          product: product.toObject(),
          movement: movement.toObject(),
        };
      });

      await this.auditService?.recordAuditLog({
        action: 'INVENTORY_STOCK_ADJUSTED',
        actor: {
          sub: userId,
          email: userId,
          fullName: userId,
          role: UserRole.ADMIN,
          companyId: companyId ?? null,
        },
        targetCollection: 'inventory_movements',
        targetId: dto.productId,
        companyId: companyId ?? null,
        metadata: {
          type: dto.type,
          quantityDelta: dto.quantityDelta,
          notes: dto.notes ?? null,
        },
      });

      return result;
    } finally {
      await session.endSession();
    }
  }

  async getProductMovements(
    productId: string,
    companyId?: string | null,
    options?: {
      type?: string;
      from?: string;
      to?: string;
      page?: number;
      limit?: number;
    },
  ) {
    if (!Types.ObjectId.isValid(productId)) {
      throw new BadRequestException('ID de producto inválido');
    }
    const filter: Record<string, unknown> = {
      productId: new Types.ObjectId(productId),
    };
    applyTenantFilter(filter, companyId);

    const validTypes = new Set([
      'INITIAL',
      'SALE',
      'ADJUSTMENT',
      'RETURN',
      'RESTOCK',
    ]);
    if (options?.type && validTypes.has(options.type.toUpperCase())) {
      filter.type = options.type.toUpperCase();
    }

    if (options?.from || options?.to) {
      const createdRange: Record<string, Date> = {};
      if (options.from) {
        const d = new Date(options.from);
        if (!isNaN(d.getTime())) createdRange.$gte = d;
      }
      if (options.to) {
        const d = new Date(options.to);
        if (!isNaN(d.getTime())) createdRange.$lte = d;
      }
      if (Object.keys(createdRange).length > 0) {
        filter.createdAt = createdRange;
      }
    }

    const safeLimit = Math.min(Math.max(1, Number(options?.limit) || 50), 200);
    const safePage = Math.max(1, Number(options?.page) || 1);
    const skip = (safePage - 1) * safeLimit;

    const queryChain = this.movementModel
      .find(filter)
      .sort({ createdAt: -1 });
    if (skip > 0 && typeof queryChain.skip === 'function') {
      queryChain.skip(skip);
    }
    return queryChain.limit(safeLimit).lean();
  }
}
