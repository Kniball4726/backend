import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { cleanCuit, validateCuit as domainValidateCuit } from '../../afip/domain/afip-cuit.validator';
import { AfipWsfeService } from '../../afip/services/afip-wsfe.service';
import { UpdateAfipSettingsDto } from '../dto/master.dto';
import { AuditService } from './audit.service';
import { AfipSettings, SettingsService } from './settings.service';

export interface MaskedAfipResponse {
  isEnabled: boolean;
  isProduction: boolean;
  cuit: string | null;
  puntoVenta: number | null;
  hasCert: boolean;
  certPreview: string | null;
  hasPrivateKey: boolean;
  privateKeyMasked: string | null;
  defaultConcepto: number;
  defaultCbteTipo: number;
  companyId?: string | null;
  companyName?: string | null;
  updatedAt: string | null;
}

export interface TestAfipConnectionResult {
  success: boolean;
  message: string;
  environment: 'Homologación (Testing)' | 'Producción';
  cuit: string | null;
  servers?: {
    appServer: string;
    dbServer: string;
    authServer: string;
  };
  diagnostics?: {
    cuitValid: boolean;
    hasCert: boolean;
    hasPrivateKey: boolean;
    latencyMs?: number;
  };
}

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
    if (!this.connection.db) {
      throw new ServiceUnavailableException('Base de datos no conectada');
    }
    return this.connection.db;
  }

  /**
   * Valida algoritmo Módulo 11 oficial para CUIT/CUIL argentino.
   */
  public validateCuit(rawCuit: string | null | undefined): boolean {
    return domainValidateCuit(rawCuit);
  }

  private maskPrivateKey(key: string | null | undefined): string | null {
    if (!key || key.trim().length === 0) return null;
    return '••••••••••••••••';
  }

  private previewCert(cert: string | null | undefined): string | null {
    if (!cert || cert.trim().length === 0) return null;
    const clean = cert.trim();
    if (clean.includes('BEGIN CERTIFICATE')) {
      const lines = clean.split('\n').filter((l) => l.trim().length > 0);
      return `Certificado X.509 (${lines.length} líneas) - [Válido]`;
    }
    return clean.slice(0, 30) + '...';
  }

  async getSettings(
    maskSecrets = true,
    companyId?: string,
  ): Promise<MaskedAfipResponse> {
    let afip: AfipSettings | null = null;
    let targetCompany: any = null;

    if (companyId && Types.ObjectId.isValid(companyId)) {
      targetCompany = await this.db
        .collection(COLLECTION_NAMES.COMPANIES)
        .findOne({ _id: new Types.ObjectId(companyId) });
      if (targetCompany?.afip) {
        afip = targetCompany.afip;
      }
    }

    if (!afip) {
      const globalSettings = await this.settingsService.getSettings();
      afip = globalSettings.afip || null;
    }

    if (!afip) {
      return {
        isEnabled: false,
        isProduction: false,
        cuit: targetCompany?.cuit || null,
        puntoVenta: 1,
        hasCert: false,
        certPreview: null,
        hasPrivateKey: false,
        privateKeyMasked: null,
        defaultConcepto: 1,
        defaultCbteTipo: 6,
        companyId: targetCompany?._id?.toString() || null,
        companyName: targetCompany?.name || null,
        updatedAt: null,
      };
    }

    return {
      isEnabled: Boolean(afip.isEnabled),
      isProduction: Boolean(afip.isProduction),
      cuit: afip.cuit || targetCompany?.cuit || null,
      puntoVenta: afip.puntoVenta ?? 1,
      hasCert: Boolean(afip.cert && afip.cert.trim().length > 0),
      certPreview: this.previewCert(afip.cert),
      hasPrivateKey: Boolean(afip.privateKey && afip.privateKey.trim().length > 0),
      privateKeyMasked: maskSecrets
        ? this.maskPrivateKey(afip.privateKey)
        : afip.privateKey,
      defaultConcepto: afip.defaultConcepto ?? 1,
      defaultCbteTipo: afip.defaultCbteTipo ?? 6,
      companyId: targetCompany?._id?.toString() || null,
      companyName: targetCompany?.name || null,
      updatedAt: afip.updatedAt ? new Date(afip.updatedAt).toISOString() : null,
    };
  }

  async getRawSettings(companyId?: string): Promise<AfipSettings | null> {
    if (typeof this.settingsService.resolveIntegrationSettings === 'function') {
      return this.settingsService.resolveIntegrationSettings('afip', companyId);
    }
    if (companyId && Types.ObjectId.isValid(companyId)) {
      const targetCompany: any = await this.db
        .collection(COLLECTION_NAMES.COMPANIES)
        .findOne({ _id: new Types.ObjectId(companyId) });
      if (targetCompany?.afip) {
        return targetCompany.afip;
      }
    }
    const globalSettings = await this.settingsService.getSettings();
    return globalSettings.afip || null;
  }

  async updateSettings(
    dto: UpdateAfipSettingsDto,
    actor: AuthenticatedUser,
    companyId?: string,
  ): Promise<MaskedAfipResponse> {
    const now = new Date();
    let existingAfip: AfipSettings | null = null;
    let targetCompany: any = null;

    if (companyId && Types.ObjectId.isValid(companyId)) {
      targetCompany = await this.db
        .collection(COLLECTION_NAMES.COMPANIES)
        .findOne({ _id: new Types.ObjectId(companyId) });
      if (targetCompany?.afip) {
        existingAfip = targetCompany.afip;
      }
    }

    if (!existingAfip) {
      const currentSettings = await this.settingsService.getSettings(true);
      existingAfip = currentSettings.afip || null;
    }

    // Validación estricta de CUIT si es suministrado
    const cleanCuit = dto.cuit?.trim() ? dto.cuit.replace(/\D/g, '') : null;
    if (cleanCuit && !this.validateCuit(cleanCuit)) {
      throw new BadRequestException(
        'El CUIT ingresado no es válido según el algoritmo oficial de AFIP / ARCA.',
      );
    }

    // Preservar clave privada existente si no fue alterada o viene enmascarada
    let resolvedPrivateKey = existingAfip?.privateKey || null;
    if (dto.privateKey !== undefined) {
      if (dto.privateKey === null || dto.privateKey.trim() === '') {
        resolvedPrivateKey = null;
      } else if (!dto.privateKey.includes('••••')) {
        resolvedPrivateKey = dto.privateKey.trim();
      }
    }

    // Preservar certificado si no fue alterado o viene con el texto de preview del panel
    let resolvedCert = existingAfip?.cert || null;
    if (dto.cert !== undefined) {
      if (dto.cert === null || dto.cert.trim() === '') {
        resolvedCert = null;
      } else if (
        !dto.cert.includes('Certificado X.509') &&
        !dto.cert.includes('configurado en servidor')
      ) {
        resolvedCert = dto.cert.trim();
      }
    }

    const nextIsProduction = dto.isProduction ?? existingAfip?.isProduction ?? false;
    const nextCuit = cleanCuit ?? existingAfip?.cuit ?? targetCompany?.cuit ?? null;
    const credentialsChanged =
      nextIsProduction !== Boolean(existingAfip?.isProduction) ||
      nextCuit !== (existingAfip?.cuit ?? null) ||
      resolvedCert !== (existingAfip?.cert ?? null) ||
      resolvedPrivateKey !== (existingAfip?.privateKey ?? null);

    const newAfip: AfipSettings = {
      isEnabled: dto.isEnabled ?? existingAfip?.isEnabled ?? false,
      isProduction: nextIsProduction,
      cuit: nextCuit,
      puntoVenta:
        dto.puntoVenta !== undefined
          ? dto.puntoVenta
          : existingAfip?.puntoVenta ?? 1,
      cert: resolvedCert,
      privateKey: resolvedPrivateKey,
      wsaaToken: credentialsChanged ? null : existingAfip?.wsaaToken ?? null,
      wsaaSign: credentialsChanged ? null : existingAfip?.wsaaSign ?? null,
      wsaaExpiresAt: credentialsChanged ? null : existingAfip?.wsaaExpiresAt ?? null,
      defaultConcepto: dto.defaultConcepto ?? existingAfip?.defaultConcepto ?? 1,
      defaultCbteTipo: dto.defaultCbteTipo ?? existingAfip?.defaultCbteTipo ?? 6,
      updatedAt: now,
    };

    if (companyId && Types.ObjectId.isValid(companyId)) {
      await this.db.collection(COLLECTION_NAMES.COMPANIES).updateOne(
        { _id: new Types.ObjectId(companyId) },
        {
          $set: {
            afip: newAfip,
            afipEnabled: newAfip.isEnabled,
            cuit: newAfip.cuit || targetCompany?.cuit,
            updatedAt: now,
          },
        },
      );
      if (targetCompany?.isDefault) {
        await this.db.collection(COLLECTION_NAMES.SYSTEM_SETTINGS).updateOne(
          { key: 'GLOBAL_CONFIG' },
          { $set: { afip: newAfip, updatedAt: now } },
          { upsert: true },
        );
        await this.settingsService.getSettings(true);
      }
    } else {
      await this.db.collection(COLLECTION_NAMES.SYSTEM_SETTINGS).updateOne(
        { key: 'GLOBAL_CONFIG' },
        {
          $set: {
            afip: newAfip,
            updatedAt: now,
          },
        },
        { upsert: true },
      );
      await this.settingsService.getSettings(true);
    }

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
    const isProduction = options?.isProductionOverride ?? raw?.isProduction ?? false;
    const rawCuit = options?.cuitOverride?.trim() || raw?.cuit || '';
    const cleanCuit = rawCuit.replace(/\D/g, '');
    const cuitValid = cleanCuit.length === 11 && this.validateCuit(cleanCuit);

    const wsUrl = isProduction
      ? 'https://servicios1.afip.gob.ar/wsfev1/service.asmx'
      : 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx';

    const envName = isProduction ? 'Producción' : 'Homologación (Testing)';

    const startTime = Date.now();
    try {
      const dummyResult = await this.wsfeService.checkDummy(isProduction, 15000);
      const failureDetail = dummyResult.errorDetail
        ? ` Detalle: ${dummyResult.errorDetail}.`
        : '';

      return {
        success: dummyResult.isAllOk,
        message: dummyResult.isAllOk
          ? `Conexión exitosa con AFIP / ARCA (${envName}) en ${dummyResult.latencyMs}ms. Todos los servidores operativos.`
          : `AFIP (${envName}) respondió con error o estado incompleto: AppServer=${dummyResult.appServer}, DbServer=${dummyResult.dbServer}, AuthServer=${dummyResult.authServer}.${failureDetail}`,
        environment: envName,
        cuit: cleanCuit || null,
        servers: {
          appServer: dummyResult.appServer,
          dbServer: dummyResult.dbServer,
          authServer: dummyResult.authServer,
        },
        diagnostics: {
          cuitValid,
          hasCert: Boolean(raw?.cert),
          hasPrivateKey: Boolean(raw?.privateKey),
          latencyMs: dummyResult.latencyMs,
        },
      };
    } catch (err: unknown) {
      const latencyMs = Date.now() - startTime;
      const isAbort = (err as Error)?.name === 'AbortError';
      const errMsg = err instanceof Error ? err.message : 'Error de red';

      this.logger.warn(
        `Prueba de conexión AFIP a ${wsUrl} finalizó con estado: ${errMsg}`,
      );

      return {
        success: false,
        message: cuitValid
          ? `No se pudo conectar con AFIP / ARCA (${envName}): ${isAbort ? 'Timeout de respuesta (>15s)' : errMsg}. El CUIT ingresado es válido.`
          : `No se pudo conectar con AFIP / ARCA (${envName}): ${isAbort ? 'Timeout de respuesta (>15s)' : errMsg}. Además, el CUIT ingresado no es válido o está incompleto.`,
        environment: envName,
        cuit: cleanCuit || null,
        servers: {
          appServer: cuitValid ? 'UNREACHABLE' : 'ERROR',
          dbServer: cuitValid ? 'UNREACHABLE' : 'ERROR',
          authServer: cuitValid ? 'UNREACHABLE' : 'ERROR',
        },
        diagnostics: {
          cuitValid,
          hasCert: Boolean(raw?.cert),
          hasPrivateKey: Boolean(raw?.privateKey),
          latencyMs,
        },
      };
    }
  }
}
