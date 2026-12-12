import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'crypto';

const ENC_PREFIX = 'enc:v1:';
const DEV_FALLBACK_ENC_SECRET = 'justimobile_dev_secrets_encryption_key_2026_pos';

function deriveEncryptionKey(companyId?: string | null): Buffer {
  const raw =
    process.env.SECRETS_ENCRYPTION_KEY?.trim() ||
    process.env.JWT_ACCESS_SECRET?.trim() ||
    DEV_FALLBACK_ENC_SECRET;

  if (
    process.env.NODE_ENV === 'production' &&
    !process.env.SECRETS_ENCRYPTION_KEY?.trim() &&
    !process.env.JWT_ACCESS_SECRET?.trim()
  ) {
    throw new Error(
      'SECRETS_ENCRYPTION_KEY (o JWT_ACCESS_SECRET) es obligatorio en producción para cifrar secretos.',
    );
  }

  return createHash('sha256')
    .update(companyId ? `${raw}:${companyId}` : raw)
    .digest();
}

export function isEncryptedSecret(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX);
}

/**
 * Cifra un secreto sensible en reposo con AES-256-GCM.
 * Si ya está cifrado (`enc:v1:...`), lo devuelve intacto (idempotente).
 */
export function encryptSecret(
  plaintext: string | null | undefined,
  companyId?: string | null,
): string | null {
  if (plaintext === null || plaintext === undefined) return null;
  const trimmed = plaintext.trim();
  if (!trimmed) return null;
  if (isEncryptedSecret(trimmed)) return trimmed;

  const key = deriveEncryptionKey(companyId);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(trimmed, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return `${ENC_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Descifra un secreto AES-256-GCM.
 * Compatible con valores heredados en texto plano (si no tienen prefijo `enc:v1:`).
 */
export function decryptSecret(
  stored: string | null | undefined,
  companyId?: string | null,
): string | null {
  if (stored === null || stored === undefined) return null;
  if (!isEncryptedSecret(stored)) return stored;

  const body = stored.slice(ENC_PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 3) {
    throw new Error('Formato de secreto cifrado inválido');
  }

  const [ivB64, tagB64, dataB64] = parts;
  const candidateKeys = companyId
    ? [deriveEncryptionKey(companyId), deriveEncryptionKey()]
    : [deriveEncryptionKey()];
  for (const key of candidateKeys) {
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(ivB64, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(dataB64, 'base64')),
        decipher.final(),
      ]);
      return decrypted.toString('utf8');
    } catch {
      // Try the legacy/global key only when tenant key fails.
    }
  }
  throw new Error('No se pudo descifrar el secreto para el tenant autenticado.');
}

export function encryptIntegrationSecrets<T extends Record<string, any>>(
  key: 'afip' | 'mercadoPago',
  value: T,
  companyId?: string | null,
): T {
  if (!value || typeof value !== 'object') return value;
  const clone: Record<string, any> = { ...value };
  if (key === 'afip') {
    if ('privateKey' in clone) {
      clone.privateKey = encryptSecret(clone.privateKey, companyId);
    }
    if ('wsaaToken' in clone) {
      clone.wsaaToken = encryptSecret(clone.wsaaToken, companyId);
    }
    if ('wsaaSign' in clone) {
      clone.wsaaSign = encryptSecret(clone.wsaaSign, companyId);
    }
  } else if (key === 'mercadoPago') {
    if ('accessToken' in clone) {
      clone.accessToken = encryptSecret(clone.accessToken, companyId);
    }
    if ('webhookSecret' in clone) {
      clone.webhookSecret = encryptSecret(clone.webhookSecret, companyId);
    }
  }
  return clone as T;
}

export function decryptIntegrationSecrets<T extends Record<string, any>>(
  key: 'afip' | 'mercadoPago',
  value: T | null | undefined,
  companyId?: string | null,
): T | null {
  if (!value || typeof value !== 'object') return (value ?? null) as T | null;
  const clone: Record<string, any> = { ...value };
  if (key === 'afip') {
    if ('privateKey' in clone) {
      clone.privateKey = decryptSecret(clone.privateKey, companyId);
    }
    if ('wsaaToken' in clone) {
      clone.wsaaToken = decryptSecret(clone.wsaaToken, companyId);
    }
    if ('wsaaSign' in clone) {
      clone.wsaaSign = decryptSecret(clone.wsaaSign, companyId);
    }
  } else if (key === 'mercadoPago') {
    if ('accessToken' in clone) {
      clone.accessToken = decryptSecret(clone.accessToken, companyId);
    }
    if ('webhookSecret' in clone) {
      clone.webhookSecret = decryptSecret(clone.webhookSecret, companyId);
    }
  }
  return clone as T;
}

export function hashRefreshToken(token: string): string {
  return `sha256:${createHash('sha256').update(token).digest('hex')}`;
}

export function safeCompareStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Resuelve secretos JWT exigiendo configuración explícita en producción.
 */
export function resolveJwtSecret(
  configService: ConfigService | undefined,
  envKey: 'JWT_ACCESS_SECRET' | 'JWT_REFRESH_SECRET',
  devFallback: string,
): string {
  const configured =
    (typeof configService?.get === 'function'
      ? configService.get<string>(envKey)
      : undefined) || process.env[envKey];

  const isProd = process.env.NODE_ENV === 'production';

  if (isProd) {
    if (!configured || configured.trim().length < 32 || configured === devFallback) {
      throw new Error(
        `Configuración insegura: ${envKey} es obligatorio en producción y debe tener al menos 32 caracteres.`,
      );
    }
    return configured.trim();
  }

  return configured?.trim() || devFallback;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }

  // IPv6 ULA / link-local
  if (
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:') ||
    host.startsWith('::ffff:127.') ||
    host.startsWith('::ffff:10.') ||
    host.startsWith('::ffff:169.254.') ||
    host.startsWith('::ffff:192.168.')
  ) {
    return true;
  }

  // IPv4 private / loopback / link-local / CGNAT
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata / link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }

  return false;
}

/**
 * Protección anti-SSRF para URLs de webhooks configuradas por el administrador.
 */
export function assertSafeWebhookUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BadRequestException('URL de webhook inválida.');
  }

  const isProd = process.env.NODE_ENV === 'production';
  const allowedProtocols = isProd ? ['https:'] : ['https:', 'http:'];
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new BadRequestException(
      isProd
        ? 'En producción los webhooks deben utilizar exclusivamente HTTPS.'
        : 'Protocolo de webhook no permitido (solo http/https).',
    );
  }

  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new BadRequestException(
      'Por seguridad (anti-SSRF), no se permiten URLs de webhook apuntando a redes locales o privadas.',
    );
  }

  return parsed;
}
