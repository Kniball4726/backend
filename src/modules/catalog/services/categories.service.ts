import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  applyTenantCatalogFilter,
  applyTenantFilter,
  parseCompanyObjectId,
} from '../../../common/helpers/tenant.helper';
import { CreateCategoryDto, UpdateCategoryDto } from '../dto/catalog.dto';
import { Category, CategoryDocument } from '../schemas/category.schema';
import { Product, ProductDocument } from '../schemas/product.schema';

@Injectable()
export class CategoriesService {
  constructor(
    @InjectModel(Category.name)
    private readonly categoryModel: Model<CategoryDocument>,
    @Optional()
    @InjectModel(Product.name)
    private readonly productModel?: Model<ProductDocument>,
  ) {}

  async createCategory(dto: CreateCategoryDto, companyId?: string | null) {
    const existingFilter: Record<string, unknown> = {
      slug: dto.slug.toLowerCase(),
    };
    applyTenantFilter(existingFilter, companyId);
    const existing = await this.categoryModel.findOne(existingFilter).lean();
    if (existing) {
      throw new ConflictException(
        `La categoría con slug "${dto.slug}" ya existe`,
      );
    }
    return this.categoryModel.create({
      ...dto,
      companyId: parseCompanyObjectId(companyId),
      slug: dto.slug.toLowerCase(),
      isActive: true,
    });
  }

  async findAllCategories(companyId?: string | null) {
    const filter: Record<string, unknown> = { isActive: true };
    applyTenantCatalogFilter(filter, companyId);
    return this.categoryModel
      .find(filter)
      .sort({ sortOrder: 1, name: 1 })
      .lean();
  }

  async updateCategory(
    id: string,
    dto: UpdateCategoryDto,
    companyId?: string | null,
  ) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('ID de categoría inválido');
    }

    const companyObjId = parseCompanyObjectId(companyId);
    if (dto.slug) {
      const slugFilter: Record<string, unknown> = {
        _id: { $ne: new Types.ObjectId(id) },
        slug: dto.slug.toLowerCase(),
      };
      if (companyObjId) slugFilter.companyId = companyObjId;
      const dup = await this.categoryModel.findOne(slugFilter).lean();
      if (dup) {
        throw new ConflictException(
          `Ya existe otra categoría con slug "${dto.slug}"`,
        );
      }
    }

    const updateSet: Record<string, unknown> = { ...dto };
    if (dto.slug) updateSet.slug = dto.slug.toLowerCase();

    const targetFilter: Record<string, unknown> = {
      _id: new Types.ObjectId(id),
    };
    if (companyObjId) targetFilter.companyId = companyObjId;

    const updated = await this.categoryModel
      .findOneAndUpdate(targetFilter, { $set: updateSet }, {
        returnDocument: 'after',
      })
      .lean();
    if (!updated) {
      throw new NotFoundException('Categoría no encontrada');
    }
    return updated;
  }

  async deleteCategory(id: string, companyId?: string | null) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('ID de categoría inválido');
    }

    const catObjId = new Types.ObjectId(id);
    const companyObjId = parseCompanyObjectId(companyId);

    if (this.productModel && typeof this.productModel.countDocuments === 'function') {
      const activeProducts = await this.productModel.countDocuments({
        categoryId: catObjId,
        isActive: true,
        ...(companyObjId ? { companyId: companyObjId } : {}),
      });
      if (activeProducts > 0) {
        throw new BadRequestException(
          `No se puede desactivar la categoría porque tiene ${activeProducts} producto(s) activo(s) asociado(s).`,
        );
      }
    }

    const targetFilter: Record<string, unknown> = { _id: catObjId };
    if (companyObjId) targetFilter.companyId = companyObjId;

    const updated = await this.categoryModel
      .findOneAndUpdate(
        targetFilter,
        { $set: { isActive: false } },
        { returnDocument: 'after' },
      )
      .lean();
    if (!updated) {
      throw new NotFoundException('Categoría no encontrada');
    }

    return {
      success: true,
      message: `Categoría "${updated.name}" desactivada correctamente`,
    };
  }
}
