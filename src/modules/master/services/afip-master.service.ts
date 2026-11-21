import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import { getConnectedDb } from '../../../common/helpers/mongo.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import {
  cleanCuit,
  validateCuit as domainValidateCuit,
} from '../../afip/domain/afip-cuit.validator';
import { AfipWsfeService } from '../../afip/services/afip-wsfe.service';
import {
  TestAfipConnectionResult,
  buildAfipTestFailureResult,
  buildAfipTestSuccessResult,
} from '../domain/afip-diagnostics.builder';
import {
  MaskedAfipResponse,
  buildNextAfipSettings,
  toMaskedAfipResponse,
} from '../domain/integration-secrets.helper';
import { UpdateAfipSettingsDto } from '../dto/master.dto';
import {
  loadTenantIntegration,
  persistTenantIntegration,
  resolveRawTenantIntegration,
} from '../helpers/tenant-integration-store.helper';
import { AuditService } from './audit.service';
import { AfipSettings, SettingsService } from './settings.service';

export { MaskedAfipResponse, TestAfipConnectionResult };

@Injectable()
export class AfipMasterService {
  private readonly logger = new Logger(AfipMasterService.name);
  private readonly wsfeService: AfipWsfeService;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly settingsService: SettingsService,
    private readonly auditService: AuditService,
    @Optional() afipWsfeService?: AfipWsfeService,
  ) {
    this.wsfeService = afipWsfeService ?? new AfipWsfeService();
  }

  private get db() {
    return getConnectedDb(this.connection);
  }

  /**
   * Valida algoritmo Módulo 11 oficial para CUIT/CUIL argentino.
   */
  public validateCuit(rawCuit: string | null | undefined): boolean {
    return domainValidateCuit(rawCuit);
  }

  async getSettings(
    maskSecrets = true,
    companyId?: string,
  ): Promise<MaskedAfipResponse> {
    const { settings, targetCompany } = await loadTenantIntegration({
      db: this.db,
      settingsService: this.settingsService,
      key: 'afip',
      companyId,
    });
    return toMaskedAfipResponse(settings, targetCompany, maskSecrets);
  }

  async getRawSettings(companyId?: string): Promise<AfipSettings | null> {
    return resolveRawTenantIntegration({
      db: this.db,
      settingsService: this.settingsService,
      key: 'afip',
      companyId,
    });
  }

  async updateSettings(
    dto: UpdateAfipSettingsDto,
    actor: AuthenticatedUser,
    companyId?: string,
  ): Promise<MaskedAfipResponse> {
    const now = new Date();
    const { settings: existingAfip, targetCompany } =
      await loadTenantIntegration({
        db: this.db,
        settingsService: this.settingsService,
        key: 'afip',
        companyId,
        forceRefreshGlobal: true,
      });

    const cleanedCuit = dto.cuit?.trim() ? cleanCuit(dto.cuit) : null;
    if (cleanedCuit && !this.validateCuit(cleanedCuit)) {
      throw new BadRequestException(
        'El CUIT ingresado no es válido según el algoritmo oficial de AFIP / ARCA.',
      );
    }

    const newAfip = buildNextAfipSettings({
      dto,
      existingAfip,
      targetCompany,
      cleanedCuit,
      now,
    });

    await persistTenantIntegration({
      db: this.db,
      settingsService: this.settingsService,
      key: 'afip',
      value: newAfip,
      companyId,
      targetCompany,
      extraCompanyFields: {
        afipEnabled: newAfip.isEnabled,
        cuit: newAfip.cuit || targetCompany?.cuit,
      },
      now,
    });

    await this.auditService.recordAuditLog({
      action: 'MASTER_AFIP_SETTINGS_UPDATED',
      actor,
      targetCollection: companyId
        ? COLLECTION_NAMES.COMPANIES
        : COLLECTION_NAMES.SYSTEM_SETTINGS,
      targetId: companyId ? `company:${companyId}` : 'GLOBAL_CONFIG:afip',
      metadata: {
        companyId: companyId || null,
        companyName: targetCompany?.name || 'Default Global',
        isEnabled: newAfip.isEnabled,
        isProduction: newAfip.isProduction,
        cuit: newAfip.cuit,
        puntoVenta: newAfip.puntoVenta,
        hasCert: Boolean(newAfip.cert),
        hasPrivateKey: Boolean(newAfip.privateKey),
        defaultConcepto: newAfip.defaultConcepto,
        defaultCbteTipo: newAfip.defaultCbteTipo,
      },
    });

    return this.getSettings(true, companyId);
  }

  /**
   * Ejecuta test de conexión en vivo contra los servidores de AFIP / ARCA (WSFEv1 FEDummy).
   */
  async testConnection(
    actor: AuthenticatedUser,
    options?: { cuitOverride?: string; isProductionOverride?: boolean },
    companyId?: string,
  ): Promise<TestAfipConnectionResult> {
    const raw = await this.getRawSettings(companyId);
    const isProduction =
      options?.isProductionOverride ?? raw?.isProduction ?? false;
    const cleanedCuit = cleanCuit(options?.cuitOverride?.trim() || raw?.cuit);
    const cuitValid = cleanedCuit.length === 11 && this.validateCuit(cleanedCuit);

    const startTime = Date.now();
    try {
      const dummyResult = await this.wsfeService.checkDummy(isProduction, 15000);
      return buildAfipTestSuccessResult({
        dummyResult,
        isProduction,
        cleanedCuit,
        cuitValid,
        rawSettings: raw,
      });
    } catch (err: unknown) {
      return buildAfipTestFailureResult({
        err,
        isProduction,
        cleanedCuit,
        cuitValid,
        rawSettings: raw,
        latencyMs: Date.now() - startTime,
        logger: this.logger,
      });
    }
  }
}
