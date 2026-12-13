import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import { decryptIntegrationSecrets } from '../../../common/helpers/crypto.helper';
import { getConnectedDb } from '../../../common/helpers/mongo.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { UpdateSystemSettingsDto } from '../dto/master.dto';
import {
  AfipSettings,
  GlobalSystemSettings,
  MercadoPagoSettings,
  buildUpdatedGlobalSettingsPayload,
  createDefaultGlobalSettings,
} from '../domain/master-settings.types';
import { executeSessionKillSwitch } from '../helpers/session-kill-switch.helper';
import { AuditService } from './audit.service';

export { AfipSettings, GlobalSystemSettings, MercadoPagoSettings };

const SETTINGS_CACHE_TTL_MS = 30_000;

@Injectable()
export class SettingsService implements OnModuleInit {
  private readonly logger = new Logger(SettingsService.name);
  private static cachedSettings: GlobalSystemSettings | null = null;
  private static cacheExpiresAt = 0;
  private static lastKillSwitchTimestampSec = 0;

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Hidrata la marca de Kill-Switch al iniciar el servidor (crítico tras reinicios en Render).
   */
  async onModuleInit(): Promise<void> {
    if (!this.connection?.db) return;
    try {
      await this.getSettings(true);
    } catch (err) {
      this.logger.warn(
        `No se pudo hidratar GLOBAL_CONFIG al inicio: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  static getLastKillSwitchTimestampSec(): number {
    return SettingsService.lastKillSwitchTimestampSec;
  }

  static resetCacheForTesting(): void {
    SettingsService.cachedSettings = null;
    SettingsService.cacheExpiresAt = 0;
    SettingsService.lastKillSwitchTimestampSec = 0;
  }

  private get db() {
    return getConnectedDb(this.connection);
  }

  async getSettings(forceRefresh = false): Promise<GlobalSystemSettings> {
    const nowMs = Date.now();
    if (
      !forceRefresh &&
      SettingsService.cachedSettings &&
      nowMs < SettingsService.cacheExpiresAt
    ) {
      return SettingsService.cachedSettings;
    }

    const doc = await this.db
      .collection(COLLECTION_NAMES.SYSTEM_SETTINGS)
      .findOne({ key: 'GLOBAL_CONFIG' });

    const resolved: GlobalSystemSettings = doc
      ? ({
          ...(doc as unknown as GlobalSystemSettings),
          afip: decryptIntegrationSecrets(
            'afip',
            (doc as unknown as GlobalSystemSettings).afip,
          ),
          mercadoPago: decryptIntegrationSecrets(
            'mercadoPago',
            (doc as unknown as GlobalSystemSettings).mercadoPago,
          ),
        } as GlobalSystemSettings)
      : createDefaultGlobalSettings();

    if (resolved.lastKillSwitchAt) {
      const ksDate =
        resolved.lastKillSwitchAt instanceof Date
          ? resolved.lastKillSwitchAt
          : new Date(String(resolved.lastKillSwitchAt));
      SettingsService.lastKillSwitchTimestampSec = Math.floor(
        ksDate.getTime() / 1000,
      );
    }

    SettingsService.cachedSettings = resolved;
    SettingsService.cacheExpiresAt = nowMs + SETTINGS_CACHE_TTL_MS;
    return resolved;
  }

  async updateSettings(dto: UpdateSystemSettingsDto, actor: AuthenticatedUser) {
    const now = new Date();
    const current = await this.getSettings(true);
    const { updatedPayload, newSettings } = buildUpdatedGlobalSettingsPayload(
      dto,
      current,
      actor,
      now,
    );

    await this.db.collection(COLLECTION_NAMES.SYSTEM_SETTINGS).updateOne(
      { key: 'GLOBAL_CONFIG' },
      {
        $set: updatedPayload,
        $setOnInsert: {
          _id: new Types.ObjectId(),
          key: 'GLOBAL_CONFIG',
          createdAt: now,
        },
      },
      { upsert: true },
    );

    SettingsService.cachedSettings = newSettings;
    SettingsService.cacheExpiresAt = Date.now() + SETTINGS_CACHE_TTL_MS;

    await this.auditService.recordAuditLog({
      action: 'MASTER_SETTINGS_UPDATED',
      actor,
      targetCollection: COLLECTION_NAMES.SYSTEM_SETTINGS,
      targetId: 'GLOBAL_CONFIG',
      metadata: updatedPayload,
    });

    return newSettings;
  }

  /**
   * Resuelve la configuración de integración ('afip' o 'mercadoPago') para una empresa
   * específica con aislamiento estricto multi-tenant:
   * - Si se indica un `companyId` de empresa secundaria (no default) y NO tiene configuración propia,
   *   devuelve `null` (nunca filtra credenciales de la empresa default).
   * - Solo usa `GLOBAL_CONFIG` si no se especificó empresa o si corresponde a la empresa default.
   */
  async resolveIntegrationSettings<K extends 'afip' | 'mercadoPago'>(
    key: K,
    companyId?: string | null,
  ): Promise<NonNullable<GlobalSystemSettings[K]> | null> {
    if (companyId !== undefined && companyId !== null) {
      if (!Types.ObjectId.isValid(companyId)) {
        throw new BadRequestException('El ID de empresa no es válido.');
      }
      const company = await this.db
        .collection(COLLECTION_NAMES.COMPANIES)
        .findOne({ _id: new Types.ObjectId(companyId) });
      if (!company) {
        throw new NotFoundException('La empresa seleccionada no existe.');
      }
      if (company?.[key]) {
        return decryptIntegrationSecrets(
          key,
          company[key] as NonNullable<GlobalSystemSettings[K]>,
          companyId,
        );
      }
      if (company && !company.isDefault) {
        return null;
      }
    }
    const globalSettings = await this.getSettings();
    return decryptIntegrationSecrets(
      key,
      (globalSettings[key] ?? null) as NonNullable<GlobalSystemSettings[K]> | null,
    );
  }

  async revokeAllMobileSessions(actor: AuthenticatedUser) {
    return executeSessionKillSwitch({
      db: this.db,
      auditService: this.auditService,
      actor,
      onPersisted: (now, killSwitchTimestampSec) => {
        // Invalidar inmediatamente en memoria todos los AccessTokens emitidos antes o en este segundo
        SettingsService.lastKillSwitchTimestampSec = killSwitchTimestampSec;
        if (SettingsService.cachedSettings) {
          SettingsService.cachedSettings = {
            ...SettingsService.cachedSettings,
            lastKillSwitchAt: now,
            updatedAt: now,
          };
        }
      },
    });
  }
}
