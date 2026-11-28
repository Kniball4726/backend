import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { AuthenticatedUser } from '../../common/enums/role.enum';
import {
  getConnectedDb,
  parseObjectIdOrThrow,
} from '../../common/helpers/mongo.helper';
import { invalidateCompanyStatusCache } from '../../common/helpers/tenant.helper';
import { COLLECTION_NAMES } from '../../database/json-schemas/constants';
import { cleanCuit, formatCuit, validateCuit } from '../afip/domain/afip-cuit.validator';
import { AuditService } from '../master/services/audit.service';
import {
  CompanyBranding,
  CompanyEntity,
  PublicBrandingInfo,
  buildCompanyUpdateFields,
  buildNewCompanyDoc,
  mapDocToCompanyEntity,
} from './domain/company.mapper';
import { CreateCompanyDto, UpdateBrandingDto, UpdateCompanyDto } from './dto/company.dto';
import { CompanyBrandingService } from './services/company-branding.service';

export { CompanyBranding, CompanyEntity, PublicBrandingInfo };

@Injectable()
export class CompaniesService implements OnModuleInit {
  private readonly brandingService: CompanyBrandingService;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly auditService: AuditService,
    @Optional() brandingService?: CompanyBrandingService,
  ) {
    this.brandingService =
      brandingService ?? new CompanyBrandingService(connection, auditService);
  }

  private get col() {
    return getConnectedDb(this.connection).collection(COLLECTION_NAMES.COMPANIES);
  }

  private async validateUniqueCuit(
    cuitInput: string,
    excludeId?: Types.ObjectId,
  ): Promise<string> {
    const rawCuit = cleanCuit(cuitInput);
    if (!validateCuit(rawCuit)) {
      throw new BadRequestException(
        excludeId
          ? `CUIT ${cuitInput} inválido según AFIP (Módulo 11)`
          : `CUIT ${cuitInput} inválido según algoritmo oficial de AFIP (Módulo 11)`,
      );
    }

    const filter = excludeId ? { cuit: rawCuit, _id: { $ne: excludeId } } : { cuit: rawCuit };
    if (await this.col.findOne(filter)) {
      throw new BadRequestException(
        excludeId
          ? `El CUIT ${formatCuit(rawCuit)} ya está registrado por otra empresa`
          : `Ya existe una empresa registrada con el CUIT ${formatCuit(rawCuit)}`,
      );
    }

    return rawCuit;
  }

  async onModuleInit() {
    await this.brandingService.ensureDefaultCompany();
  }

  async getPublicBranding(companyId?: string): Promise<PublicBrandingInfo> {
    return this.brandingService.getPublicBranding(companyId);
  }

  async findAll(): Promise<CompanyEntity[]> {
    const docs = await this.col
      .find()
      .sort({ isDefault: -1, createdAt: -1 })
      .toArray();
    return docs.map(mapDocToCompanyEntity);
  }

  async findById(id: string): Promise<CompanyEntity> {
    const objectId = parseObjectIdOrThrow(id, 'ID de empresa inválido');
    const doc = await this.col.findOne({ _id: objectId });
    if (!doc) {
      throw new NotFoundException('Empresa no encontrada');
    }
    return mapDocToCompanyEntity(doc);
  }

  async create(dto: CreateCompanyDto, actor: AuthenticatedUser): Promise<CompanyEntity> {
    const rawCuit = await this.validateUniqueCuit(dto.cuit);
    const companyDoc = buildNewCompanyDoc(dto, rawCuit);
    await this.col.insertOne(companyDoc as any);

    await this.auditService.recordAuditLog({
      action: 'COMPANY_CREATED',
      actor,
      targetCollection: COLLECTION_NAMES.COMPANIES,
      targetId: companyDoc._id.toString(),
      metadata: { companyName: companyDoc.name, cuit: companyDoc.cuitFormatted },
    });

    return companyDoc;
  }

  async update(
    id: string,
    dto: UpdateCompanyDto,
    actor: AuthenticatedUser,
  ): Promise<CompanyEntity> {
    const existing = await this.findById(id);
    const objectId = parseObjectIdOrThrow(id, 'ID de empresa inválido');
    const updates = buildCompanyUpdateFields(dto, existing);

    if (dto.cuit !== undefined) {
      const rawCuit = await this.validateUniqueCuit(dto.cuit, objectId);
      updates.cuit = rawCuit;
      updates.cuitFormatted = formatCuit(rawCuit);
    }

    await this.col.updateOne({ _id: objectId }, { $set: updates });

    await this.auditService.recordAuditLog({
      action: 'COMPANY_UPDATED',
      actor,
      targetCollection: COLLECTION_NAMES.COMPANIES,
      targetId: id,
      metadata: { updatedFields: Object.keys(updates) },
    });

    return this.findById(id);
  }

  async toggleStatus(id: string, actor: AuthenticatedUser): Promise<CompanyEntity> {
    const existing = await this.findById(id);
    const objectId = parseObjectIdOrThrow(id, 'ID de empresa inválido');
    const newStatus = existing.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';

    await this.col.updateOne(
      { _id: objectId },
      { $set: { status: newStatus, updatedAt: new Date() } },
    );
    invalidateCompanyStatusCache(id);

    await this.auditService.recordAuditLog({
      action: 'COMPANY_STATUS_TOGGLED',
      actor,
      targetCollection: COLLECTION_NAMES.COMPANIES,
      targetId: id,
      metadata: { previousStatus: existing.status, newStatus },
    });

    return this.findById(id);
  }

  async updateBranding(
    companyId: string | null | undefined,
    dto: UpdateBrandingDto,
    actor: AuthenticatedUser,
  ): Promise<PublicBrandingInfo> {
    return this.brandingService.updateBranding(companyId, dto, actor);
  }
}
