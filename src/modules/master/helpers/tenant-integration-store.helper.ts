import { Types } from 'mongoose';
import { ConnectedMongoDb } from '../../../common/helpers/mongo.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { GlobalSystemSettings } from '../domain/master-settings.types';
import { SettingsService } from '../services/settings.service';

export type TenantIntegrationKey = 'afip' | 'mercadoPago';

export async function loadTenantIntegration<K extends TenantIntegrationKey>(params: {
  db: ConnectedMongoDb;
  settingsService: SettingsService;
  key: K;
  companyId?: string;
  forceRefreshGlobal?: boolean;
}): Promise<{
  settings: NonNullable<GlobalSystemSettings[K]> | null;
  targetCompany: any;
}> {
  const { db, settingsService, key, companyId, forceRefreshGlobal } = params;
  let settings: NonNullable<GlobalSystemSettings[K]> | null = null;
  let targetCompany: any = null;

  if (companyId && Types.ObjectId.isValid(companyId)) {
    targetCompany = await db
      .collection(COLLECTION_NAMES.COMPANIES)
      .findOne({ _id: new Types.ObjectId(companyId) });
    if (targetCompany?.[key]) {
      settings = targetCompany[key] as NonNullable<GlobalSystemSettings[K]>;
    }
  }

  if (!settings) {
    const globalSettings = forceRefreshGlobal
      ? await settingsService.getSettings(true)
      : await settingsService.getSettings();
    settings = (globalSettings[key] || null) as NonNullable<
      GlobalSystemSettings[K]
    > | null;
  }

  return { settings, targetCompany };
}

export async function resolveRawTenantIntegration<
  K extends TenantIntegrationKey,
>(params: {
  db: ConnectedMongoDb;
  settingsService: SettingsService;
  key: K;
  companyId?: string;
}): Promise<NonNullable<GlobalSystemSettings[K]> | null> {
  const { db, settingsService, key, companyId } = params;
  if (typeof settingsService.resolveIntegrationSettings === 'function') {
    return settingsService.resolveIntegrationSettings(key, companyId);
  }
  const { settings } = await loadTenantIntegration({
    db,
    settingsService,
    key,
    companyId,
    forceRefreshGlobal: false,
  });
  return settings;
}

export async function persistTenantIntegration<
  K extends TenantIntegrationKey,
>(params: {
  db: ConnectedMongoDb;
  settingsService: SettingsService;
  key: K;
  value: NonNullable<GlobalSystemSettings[K]>;
  companyId?: string;
  targetCompany?: any;
  extraCompanyFields?: Record<string, unknown>;
  now: Date;
}): Promise<void> {
  const {
    db,
    settingsService,
    key,
    value,
    companyId,
    targetCompany,
    extraCompanyFields,
    now,
  } = params;

  if (companyId && Types.ObjectId.isValid(companyId)) {
    await db.collection(COLLECTION_NAMES.COMPANIES).updateOne(
      { _id: new Types.ObjectId(companyId) },
      {
        $set: {
          [key]: value,
          ...(extraCompanyFields ?? {}),
          updatedAt: now,
        },
      },
    );

    if (targetCompany?.isDefault) {
      await db.collection(COLLECTION_NAMES.SYSTEM_SETTINGS).updateOne(
        { key: 'GLOBAL_CONFIG' },
        { $set: { [key]: value, updatedAt: now } },
        { upsert: true },
      );
      await settingsService.getSettings(true);
    }
    return;
  }

  await db.collection(COLLECTION_NAMES.SYSTEM_SETTINGS).updateOne(
    { key: 'GLOBAL_CONFIG' },
    {
      $set: {
        [key]: value,
        updatedAt: now,
      },
    },
    { upsert: true },
  );
  await settingsService.getSettings(true);
}
