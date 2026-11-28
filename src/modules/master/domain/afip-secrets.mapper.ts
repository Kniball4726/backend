import * as forge from 'node-forge';
import { UpdateAfipSettingsDto } from '../dto/master.dto';
import {
  maskPrivateKey,
  previewX509Cert,
  resolveUpdatedCert,
  resolveUpdatedSecret,
} from './secret-masking.utils';
import { AfipSettings } from './master-settings.types';

export interface AfipCertValidityStatus {
  expiresAt: string;
  daysRemaining: number;
  isExpired: boolean;
  subjectCn: string | null;
}

export function inspectX509Certificate(
  certPem?: string | null,
): AfipCertValidityStatus | null {
  if (!certPem || !certPem.includes('BEGIN CERTIFICATE')) {
    return null;
  }
  try {
    const parsed = forge.pki.certificateFromPem(certPem);
    const notAfter = parsed?.validity?.notAfter;
    if (!notAfter || isNaN(notAfter.getTime())) {
      return null;
    }
    const diffMs = notAfter.getTime() - Date.now();
    const cnField = parsed.subject?.getField?.('CN');
    const subjectCn =
      cnField && typeof cnField.value === 'string' ? cnField.value : null;
    return {
      expiresAt: notAfter.toISOString(),
      daysRemaining: Math.ceil(diffMs / 86_400_000),
      isExpired: diffMs <= 0,
      subjectCn,
    };
  } catch {
    return null;
  }
}

export interface MaskedAfipResponse {
  isEnabled: boolean;
  isProduction: boolean;
  cuit: string | null;
  puntoVenta: number | null;
  hasCert: boolean;
  certPreview: string | null;
  certStatus?: AfipCertValidityStatus | null;
  hasPrivateKey: boolean;
  privateKeyMasked: string | null;
  defaultConcepto: number;
  defaultCbteTipo: number;
  companyId?: string | null;
  companyName?: string | null;
  updatedAt: string | null;
}

export function toMaskedAfipResponse(
  afip: AfipSettings | null,
  targetCompany: any,
  maskSecrets: boolean,
): MaskedAfipResponse {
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
    certPreview: previewX509Cert(afip.cert),
    certStatus: inspectX509Certificate(afip.cert),
    hasPrivateKey: Boolean(afip.privateKey && afip.privateKey.trim().length > 0),
    privateKeyMasked: maskSecrets
      ? maskPrivateKey(afip.privateKey)
      : afip.privateKey,
    defaultConcepto: afip.defaultConcepto ?? 1,
    defaultCbteTipo: afip.defaultCbteTipo ?? 6,
    companyId: targetCompany?._id?.toString() || null,
    companyName: targetCompany?.name || null,
    updatedAt: afip.updatedAt ? new Date(afip.updatedAt).toISOString() : null,
  };
}

export function buildNextAfipSettings(params: {
  dto: UpdateAfipSettingsDto;
  existingAfip: AfipSettings | null;
  targetCompany: any;
  cleanedCuit: string | null;
  now: Date;
}): AfipSettings {
  const { dto, existingAfip, targetCompany, cleanedCuit, now } = params;
  const resolvedPrivateKey = resolveUpdatedSecret(
    dto.privateKey,
    existingAfip?.privateKey,
    '••••',
  );
  const resolvedCert = resolveUpdatedCert(dto.cert, existingAfip?.cert);

  const nextIsProduction = dto.isProduction ?? existingAfip?.isProduction ?? false;
  const nextCuit =
    cleanedCuit ?? existingAfip?.cuit ?? targetCompany?.cuit ?? null;
  const credentialsChanged =
    nextIsProduction !== Boolean(existingAfip?.isProduction) ||
    nextCuit !== (existingAfip?.cuit ?? null) ||
    resolvedCert !== (existingAfip?.cert ?? null) ||
    resolvedPrivateKey !== (existingAfip?.privateKey ?? null);

  return {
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
    wsaaExpiresAt: credentialsChanged
      ? null
      : existingAfip?.wsaaExpiresAt ?? null,
    defaultConcepto: dto.defaultConcepto ?? existingAfip?.defaultConcepto ?? 1,
    defaultCbteTipo: dto.defaultCbteTipo ?? existingAfip?.defaultCbteTipo ?? 6,
    updatedAt: now,
  };
}
