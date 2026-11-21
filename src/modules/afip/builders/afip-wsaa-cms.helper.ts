import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as forge from 'node-forge';
import {
  extractSoapFault,
  formatArgentinaIso,
  unescapeXmlEntities,
} from '../domain/afip-xml.utils';

export interface WsaaAccessTicket {
  token: string;
  sign: string;
  expiresAt: Date;
}

/**
 * Construye el Ticket de Requerimiento de Acceso (TRA) XML para el servicio `wsfe`.
 */
export function buildTraXml(now: Date = new Date()): string {
  const uniqueId = Math.floor(now.getTime() / 1000) & 0x7fffffff;
  const generationTime = formatArgentinaIso(
    new Date(now.getTime() - 5 * 60 * 1000),
  );
  const expirationTime = formatArgentinaIso(
    new Date(now.getTime() + 12 * 60 * 60 * 1000),
  );

  return `<?xml version="1.0" encoding="UTF-8"?>
<loginTicketRequest version="1.0">
  <header>
    <uniqueId>${uniqueId}</uniqueId>
    <generationTime>${generationTime}</generationTime>
    <expirationTime>${expirationTime}</expirationTime>
  </header>
  <service>wsfe</service>
</loginTicketRequest>`;
}

/**
 * Firma el TRA XML en formato CMS / PKCS#7 SignedData (non-detached) codificado en Base64.
 */
export function signTraToCmsBase64(
  traXml: string,
  certPem: string,
  privateKeyPem: string,
): string {
  let cert: forge.pki.Certificate;
  let privateKey: forge.pki.PrivateKey;

  try {
    cert = forge.pki.certificateFromPem(certPem.trim());
  } catch {
    throw new BadRequestException(
      'El certificado X.509 de AFIP configurado no tiene un formato PEM válido.',
    );
  }

  if (
    cert.validity?.notAfter &&
    cert.validity.notAfter.getTime() < Date.now()
  ) {
    throw new BadRequestException(
      `El certificado X.509 de AFIP venció el ${cert.validity.notAfter.toISOString().slice(0, 10)}. Renové el certificado en ARCA/AFIP y cárgalo en Control Master.`,
    );
  }

  try {
    privateKey = forge.pki.privateKeyFromPem(privateKeyPem.trim());
  } catch {
    throw new BadRequestException(
      'La clave privada RSA de AFIP configurada no tiene un formato PEM válido.',
    );
  }

  const p7 = forge.pkcs7.createSignedData();
  p7.content = forge.util.createBuffer(traXml, 'utf8');
  p7.addCertificate(cert);
  p7.addSigner({
    key: privateKey as forge.pki.rsa.PrivateKey,
    certificate: cert,
    digestAlgorithm: forge.pki.oids.sha256,
    authenticatedAttributes: [
      { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
      { type: forge.pki.oids.messageDigest },
      { type: forge.pki.oids.signingTime },
    ],
  });
  p7.sign();

  const derBytes = forge.asn1.toDer(p7.toAsn1()).getBytes();
  return forge.util.encode64(derBytes);
}

export function buildLoginCmsSoapEnvelope(cmsBase64: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov">
  <soapenv:Header/>
  <soapenv:Body>
    <wsaa:loginCms>
      <wsaa:in0>${cmsBase64}</wsaa:in0>
    </wsaa:loginCms>
  </soapenv:Body>
</soapenv:Envelope>`;
}

export function parseLoginCmsResponse(params: {
  ok: boolean;
  status: number;
  xmlText: string;
}): WsaaAccessTicket {
  const { ok, status, xmlText } = params;
  const fault = extractSoapFault(xmlText);
  if (!ok || fault !== null) {
    const detail = fault !== null ? fault : `HTTP ${status} desde AFIP WSAA`;
    throw new ServiceUnavailableException(
      `AFIP WSAA rechazó la autenticación: ${detail}`,
    );
  }

  const returnMatch = xmlText.match(
    /<(?:\w+:)?loginCmsReturn>([\s\S]*?)<\/(?:\w+:)?loginCmsReturn>/i,
  );
  const taXml = returnMatch ? unescapeXmlEntities(returnMatch[1]) : xmlText;

  const tokenMatch = taXml.match(/<token>([\s\S]*?)<\/token>/i);
  const signMatch = taXml.match(/<sign>([\s\S]*?)<\/sign>/i);
  const expMatch = taXml.match(/<expirationTime>([\s\S]*?)<\/expirationTime>/i);

  if (!tokenMatch || !signMatch) {
    throw new ServiceUnavailableException(
      'AFIP WSAA no devolvió el Ticket de Acceso (token/sign) esperado.',
    );
  }

  const expiresAt = expMatch
    ? new Date(expMatch[1].trim())
    : new Date(Date.now() + 11 * 60 * 60 * 1000);

  return {
    token: tokenMatch[1].trim(),
    sign: signMatch[1].trim(),
    expiresAt: Number.isNaN(expiresAt.getTime())
      ? new Date(Date.now() + 11 * 60 * 60 * 1000)
      : expiresAt,
  };
}
