export function maskPrivateKey(key: string | null | undefined): string | null {
  if (!key || key.trim().length === 0) return null;
  return '••••••••••••••••';
}

export function previewX509Cert(
  cert: string | null | undefined,
): string | null {
  if (!cert || cert.trim().length === 0) return null;
  const clean = cert.trim();
  if (clean.includes('BEGIN CERTIFICATE')) {
    const lines = clean.split('\n').filter((l) => l.trim().length > 0);
    return `Certificado X.509 (${lines.length} líneas) - [Válido]`;
  }
  return clean.slice(0, 30) + '...';
}

export function maskAccessToken(
  token: string | null | undefined,
): string | null {
  if (!token || token.trim().length === 0) return null;
  const clean = token.trim();
  if (clean.length <= 12) return '****';
  const prefix = clean.slice(0, 8);
  const suffix = clean.slice(-4);
  return `${prefix}-****-****-${suffix}`;
}

export function resolveUpdatedSecret(
  incoming: string | null | undefined,
  existing: string | null | undefined,
  maskPattern: string,
): string | null {
  if (incoming === undefined) {
    return existing || null;
  }
  if (incoming === null || incoming.trim() === '') {
    return null;
  }
  if (incoming.includes(maskPattern)) {
    return existing || null;
  }
  return incoming.trim();
}

export function resolveUpdatedCert(
  incoming: string | null | undefined,
  existing: string | null | undefined,
): string | null {
  if (incoming === undefined) {
    return existing || null;
  }
  if (incoming === null || incoming.trim() === '') {
    return null;
  }
  if (
    incoming.includes('Certificado X.509') ||
    incoming.includes('configurado en servidor')
  ) {
    return existing || null;
  }
  return incoming.trim();
}
