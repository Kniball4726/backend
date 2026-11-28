import { Injectable } from '@nestjs/common';
import {
  CreateCategoryDto,
  CreateProductDto,
  UpdateCategoryDto,
  UpdateProductDto,
} from './dto/catalog.dto';
import { CatalogSyncService } from './services/catalog-sync.service';
import { CategoriesService } from './services/categories.service';
import { ProductsService } from './services/products.service';

@Injectable()
export class CatalogService {
  constructor(
    private readonly categoriesService: CategoriesService,
    private readonly productsService: ProductsService,
    private readonly catalogSyncService: CatalogSyncService,
  ) {}

  createCategory(dto: CreateCategoryDto, companyId?: string | null) {
    return this.categoriesService.createCategory(dto, companyId);
  }

  findAllCategories(companyId?: string | null) {
    return this.categoriesService.findAllCategories(companyId);
  }

  updateCategory(
    id: string,
    dto: UpdateCategoryDto,
    companyId?: string | null,
  ) {
    return this.categoriesService.updateCategory(id, dto, companyId);
  }

  deleteCategory(id: string, companyId?: string | null) {
    return this.categoriesService.deleteCategory(id, companyId);
  }

  createProduct(dto: CreateProductDto, companyId?: string | null) {
    return this.productsService.createProduct(dto, companyId);
  }

  findAllProducts(
    categoryId?: string,
    search?: string,
    includeInactive = false,
    companyId?: string | null,
  ) {
    return this.productsService.findAllProducts(
      categoryId,
      search,
      includeInactive,
      companyId,
    );
  }

  findByBarcode(barcode: string, companyId?: string | null) {
    return this.productsService.findByBarcode(barcode, companyId);
  }

  updateProduct(id: string, dto: UpdateProductDto, companyId?: string | null) {
    return this.productsService.updateProduct(id, dto, companyId);
  }

  deleteProduct(id: string, companyId?: string | null) {
    return this.productsService.deleteProduct(id, companyId);
  }

  syncCatalogDelta(updatedSince?: string, companyId?: string | null) {
    return this.catalogSyncService.syncCatalogDelta(updatedSince, companyId);
  }
}
