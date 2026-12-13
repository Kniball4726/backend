import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import { getConnectedDb } from '../../../common/helpers/mongo.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { AuditService } from '../../master/services/audit.service';
import {
  DEFAULT_BRANDING,
  PublicBrandingInfo,
  buildDefaultCompanyDoc,
  mapDocToPublicBranding,
  mergeBrandingUpdate,
} from '../domain/company.mapper';
import { UpdateBrandingDto } from '../dto/company.dto';

@Injectable()
export class CompanyBrandingService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly auditService: AuditService,
  ) {}

  private get db() {
    return getConnectedDb(this.connection);
  }

  async resolveTargetCompany(companyId?: string | null): Promise<any | null> {
    const col = this.db.collection(COLLECTION_NAMES.COMPANIES);
    let doc: any = null;

    if (companyId !== undefined && companyId !== null) {
      if (!Types.ObjectId.isValid(companyId)) {
        throw new BadRequestException('El ID de empresa no es válido.');
      }
      doc = await col.findOne({ _id: new Types.ObjectId(companyId) });
      if (!doc) {
        throw new NotFoundException('La empresa seleccionada no existe.');
      }
      return doc;
    }

    if (!doc) {
      doc = await col.findOne({ isDefault: true });
      if (!doc) {
        doc = await col.findOne({ status: 'ACTIVE' });
      }
    }

    return doc;
  }

  async ensureDefaultCompany(): Promise<void> {
    if (!this.connection.db) return;
    try {
      const col = this.db.collection(COLLECTION_NAMES.COMPANIES);
      const count = await col.countDocuments();
      if (count === 0) {
        await col.insertOne(buildDefaultCompanyDoc() as any);
      }
    } catch {
      // Ignorar en entornos de pruebas aisladas si la DB no está lista en onModuleInit
    }
  }

  async getPublicBranding(companyId?: string): Promise<PublicBrandingInfo> {
    try {
      if (!companyId || companyId === 'default' || !Types.ObjectId.isValid(companyId)) {
        return DEFAULT_BRANDING;
      }
      const doc = await this.resolveTargetCompany(companyId);
      return mapDocToPublicBranding(doc);
    } catch {
      return DEFAULT_BRANDING;
    }
  }

  async updateBranding(
    companyId: string | null | undefined,
    dto: UpdateBrandingDto,
    actor: AuthenticatedUser,
  ): Promise<PublicBrandingInfo> {
    const targetDoc = await this.resolveTargetCompany(companyId);
    if (!targetDoc) {
      throw new NotFoundException(
        'No se encontró ninguna empresa para configurar la marca',
      );
    }

    const updates = mergeBrandingUpdate(targetDoc, dto);

    await this.db
      .collection(COLLECTION_NAMES.COMPANIES)
      .updateOne({ _id: targetDoc._id }, { $set: updates });

    await this.auditService.recordAuditLog({
      action: 'BRANDING_UPDATED',
      actor,
      targetCollection: COLLECTION_NAMES.COMPANIES,
      targetId: targetDoc._id.toString(),
      metadata: {
        companyName: updates.name || targetDoc.name,
        logoUpdated: Boolean(dto.logoUrl || dto.customSvg),
      },
    });

    return this.getPublicBranding(targetDoc._id.toString());
  }
}
