import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import { fetchWithTimeout } from '../../../common/helpers/http.helper';
import { getConnectedDb } from '../../../common/helpers/mongo.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import {
  MaskedMercadoPagoResponse,
  buildNextMercadoPagoSettings,
  toMaskedMercadoPagoResponse,
} from '../domain/integration-secrets.helper';
import { UpdateMercadoPagoSettingsDto } from '../dto/master.dto';
import {
  loadTenantIntegration,
  persistTenantIntegration,
  resolveRawTenantIntegration,
} from '../helpers/tenant-integration-store.helper';
import { AuditService } from './audit.service';
import { MercadoPagoSettings, SettingsService } from './settings.service';

export { MaskedMercadoPagoResponse };

@Injectable()
export class MercadoPagoMasterService {
  private readonly logger = new Logger(MercadoPagoMasterService.name);

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly settingsService: SettingsService,
    private readonly auditService: AuditService,
  ) {}

  private get db() {
    return getConnectedDb(this.connection);
  }

  async getSettings(
    maskSecrets = true,
    companyId?: string,
  ): Promise<MaskedMercadoPagoResponse> {
    const { settings, targetCompany } = await loadTenantIntegration({
      db: this.db,
      settingsService: this.settingsService,
      key: 'mercadoPago',
      companyId,
    });
    return toMaskedMercadoPagoResponse(settings, targetCompany, maskSecrets);
  }

  async getRawSettings(companyId?: string): Promise<MercadoPagoSettings | null> {
    return resolveRawTenantIntegration({
      db: this.db,
      settingsService: this.settingsService,
      key: 'mercadoPago',
      companyId,
    });
  }

  async updateSettings(
    dto: UpdateMercadoPagoSettingsDto,
    actor: AuthenticatedUser,
    companyId?: string,
  ): Promise<MaskedMercadoPagoResponse> {
    const now = new Date();
    const { settings: existingMp, targetCompany } = await loadTenantIntegration({
      db: this.db,
      settingsService: this.settingsService,
      key: 'mercadoPago',
      companyId,
      forceRefreshGlobal: true,
    });

    const newMp = buildNextMercadoPagoSettings({ dto, existingMp, now });
    await persistTenantIntegration({
      db: this.db,
      settingsService: this.settingsService,
      key: 'mercadoPago',
      value: newMp,
      companyId,
      targetCompany,
      extraCompanyFields: { mercadoPagoEnabled: newMp.isEnabled },
      now,
    });

    await this.auditService.recordAuditLog({
      action: 'MASTER_MERCADOPAGO_SETTINGS_UPDATED',
      actor,
      targetCollection: companyId
        ? COLLECTION_NAMES.COMPANIES
        : COLLECTION_NAMES.SYSTEM_SETTINGS,
      targetId: companyId ? `company:${companyId}` : 'GLOBAL_CONFIG:mercadoPago',
      metadata: {
        companyId: companyId || null,
        companyName: targetCompany?.name || 'Default Global',
        isEnabled: newMp.isEnabled,
        isSandbox: newMp.isSandbox,
        hasAccessToken: Boolean(newMp.accessToken),
        posId: newMp.posId,
        userId: newMp.userId,
      },
    });

    return this.getSettings(true, companyId);
  }

  async testConnection(
    actor: AuthenticatedUser,
    tokenOverride?: string,
    companyId?: string,
  ) {
    let token = tokenOverride?.trim();
    if (!token || token.includes('****')) {
      const raw = await this.getRawSettings(companyId);
      token = raw?.accessToken || undefined;
    }

    if (!token) {
      throw new BadRequestException(
        'No se ha configurado un Access Token de Mercado Pago para realizar la prueba.',
      );
    }

    try {
      const { response: res } = await fetchWithTimeout(
        'https://api.mercadopago.com/users/me',
        {
          headers: {
            Authorization: `Bearer ${token}`,
            'User-Agent': 'JustiMobile-POS-Master/1.0',
          },
        },
        12_000,
      );

      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        const errorMsg = data?.message || data?.error || `Error HTTP ${res.status}`;
        throw new BadRequestException(`Mercado Pago rechazó la conexión: ${errorMsg}`);
      }

      await this.auditService.recordAuditLog({
        action: 'MASTER_MERCADOPAGO_CONNECTION_TEST',
        actor,
        targetCollection: COLLECTION_NAMES.SYSTEM_SETTINGS,
        targetId: 'MERCADOPAGO_API',
        metadata: { siteId: data.site_id, nickname: data.nickname, collectorId: data.id },
      });

      return {
        success: true,
        status: 'ACTIVE',
        collectorId: data.id,
        nickname: data.nickname,
        email: data.email,
        siteId: data.site_id,
        message: `¡Conexión exitosa con Mercado Pago! Cuenta activa: ${data.nickname} (${data.site_id}).`,
      };
    } catch (err: unknown) {
      if (err instanceof BadRequestException) throw err;
      const isAbort = err instanceof Error && err.name === 'AbortError';
      const msg = isAbort
        ? 'Tiempo de espera agotado (>12s) al conectar con Mercado Pago'
        : err instanceof Error
          ? err.message
          : 'Fallo de conexión de red';
      throw new BadRequestException(
        `No fue posible comunicarse con la API de Mercado Pago: ${msg}`,
      );
    }
  }
}
