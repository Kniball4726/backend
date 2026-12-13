import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  decryptIntegrationSecrets,
  encryptIntegrationSecrets,
} from '../../../common/helpers/crypto.helper';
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

  if (companyId !== undefined) {
    if (!Types.ObjectId.isValid(companyId)) {
      throw new BadRequestException('El ID de empresa no es válido.');
    }
    targetCompany = await db
      .collection(COLLECTION_NAMES.COMPANIES)
      .findOne({ _id: new Types.ObjectId(companyId) });
    if (!targetCompany) {
      throw new NotFoundException('La empresa seleccionada no existe.');
    }
    if (targetCompany?.[key]) {
      settings = decryptIntegrationSecrets(
        key,
        targetCompany[key] as NonNullable<GlobalSystemSettings[K]>,
        companyId,
      );
    }
    // Aislamiento estricto: si la empresa existe y no es default, no heredar GLOBAL_CONFIG de otra empresa
    if (!settings && targetCompany && !targetCompany.isDefault) {
      return { settings: null, targetCompany };
    }
  }

  if (!settings) {
    const globalSettings = forceRefreshGlobal
      ? await settingsService.getSettings(true)
      : await settingsService.getSettings();
    settings = decryptIntegrationSecrets(
      key,
      (globalSettings[key] || null) as NonNullable<GlobalSystemSettings[K]> | null,
      companyId,
    );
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

  const tenantEncryptedValue = encryptIntegrationSecrets(
    key,
    value,
    companyId,
  );

  if (companyId !== undefined) {
    if (!Types.ObjectId.isValid(companyId)) {
      throw new BadRequestException('El ID de empresa no es válido.');
    }
    const companyObjectId = new Types.ObjectId(companyId);
    const company =
      targetCompany ??
      (await db
        .collection(COLLECTION_NAMES.COMPANIES)
        .findOne({ _id: companyObjectId }));
    if (!company) {
      throw new NotFoundException('La empresa seleccionada no existe.');
    }
    const result = await db.collection(COLLECTION_NAMES.COMPANIES).updateOne(
      { _id: companyObjectId },
      {
        $set: {
          [key]: tenantEncryptedValue,
          ...(extraCompanyFields ?? {}),
          updatedAt: now,
        },
      },
    );
    if (result.matchedCount === 0) {
      throw new NotFoundException('La empresa seleccionada ya no existe.');
    }

    if (company.isDefault) {
      const globalEncryptedValue = encryptIntegrationSecrets(key, value);
      await db.collection(COLLECTION_NAMES.SYSTEM_SETTINGS).updateOne(
        { key: 'GLOBAL_CONFIG' },
        { $set: { [key]: globalEncryptedValue, updatedAt: now } },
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
        [key]: tenantEncryptedValue,
        updatedAt: now,
      },
    },
    { upsert: true },
  );
  await settingsService.getSettings(true);
}
