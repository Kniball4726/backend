import { UpdateMercadoPagoSettingsDto } from '../dto/master.dto';
import {
  maskAccessToken,
  resolveUpdatedSecret,
} from './secret-masking.utils';
import { MercadoPagoSettings } from './master-settings.types';

export interface MaskedMercadoPagoResponse {
  isEnabled: boolean;
  isSandbox: boolean;
  publicKey: string | null;
  accessTokenMasked: string | null;
  hasAccessToken: boolean;
  hasWebhookSecret: boolean;
  posId: string | null;
  userId: string | null;
  companyId?: string | null;
  companyName?: string | null;
  updatedAt: string | null;
}

export function toMaskedMercadoPagoResponse(
  mp: MercadoPagoSettings | null,
  targetCompany: any,
  maskSecrets: boolean,
): MaskedMercadoPagoResponse {
  if (!mp) {
    return {
      isEnabled: false,
      isSandbox: true,
      publicKey: null,
      accessTokenMasked: null,
      hasAccessToken: false,
      hasWebhookSecret: false,
      posId: null,
      userId: null,
      companyId: targetCompany?._id?.toString() || null,
      companyName: targetCompany?.name || null,
      updatedAt: null,
    };
  }

  return {
    isEnabled: Boolean(mp.isEnabled),
    isSandbox: mp.isSandbox ?? true,
    publicKey: mp.publicKey || null,
    accessTokenMasked: maskSecrets
      ? maskAccessToken(mp.accessToken)
      : mp.accessToken,
    hasAccessToken: Boolean(mp.accessToken && mp.accessToken.trim().length > 0),
    hasWebhookSecret: Boolean(
      mp.webhookSecret && mp.webhookSecret.trim().length > 0,
    ),
    posId: mp.posId || null,
    userId: mp.userId || null,
    companyId: targetCompany?._id?.toString() || null,
    companyName: targetCompany?.name || null,
    updatedAt: mp.updatedAt ? new Date(mp.updatedAt).toISOString() : null,
  };
}

export function buildNextMercadoPagoSettings(params: {
  dto: UpdateMercadoPagoSettingsDto;
  existingMp: MercadoPagoSettings | null;
  now: Date;
}): MercadoPagoSettings {
  const { dto, existingMp, now } = params;
  const resolvedAccessToken = resolveUpdatedSecret(
    dto.accessToken,
    existingMp?.accessToken,
    '****',
  );
  const resolvedWebhookSecret = resolveUpdatedSecret(
    dto.webhookSecret,
    existingMp?.webhookSecret,
    '****',
  );

  return {
    isEnabled: dto.isEnabled ?? existingMp?.isEnabled ?? false,
    isSandbox: dto.isSandbox ?? existingMp?.isSandbox ?? true,
    publicKey:
      dto.publicKey !== undefined
        ? dto.publicKey?.trim() || null
        : existingMp?.publicKey || null,
    accessToken: resolvedAccessToken,
    webhookSecret: resolvedWebhookSecret,
    posId:
      dto.posId !== undefined
        ? dto.posId?.trim() || null
        : existingMp?.posId || null,
    userId:
      dto.userId !== undefined
        ? dto.userId?.trim() || null
        : existingMp?.userId || null,
    updatedAt: now,
  };
}
