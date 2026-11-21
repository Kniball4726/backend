import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import * as forge from 'node-forge';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { AfipSettings, SettingsService } from '../../master/services/settings.service';
import { AFIP_URLS } from '../afip.constants';
import { cleanCuit } from '../domain/afip-cuit.validator';

export interface WsaaAccessTicket {
  token: string;
  sign: string;
  expiresAt: Date;
}

const TA_SAFETY_MARGIN_MS = 5 * 60 * 1000; // Renovar 5 min antes de vencer

export function formatArgentinaIso(date: Date): string {
  const ar = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  return ar.toISOString().replace(/\.\d{3}Z$/, '-03:00');
}

function unescapeXmlEntities(xml: string): string {
  return xml
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

@Injectable()
export class AfipWsaaService {
  private readonly logger = new Logger(AfipWsaaService.name);
  private readonly inFlightTickets = new Map<string, Promise<WsaaAccessTicket>>();

  constructor(
    @Optional() @InjectConnection() private readonly connection?: Connection,
    @Optional() private readonly settingsService?: SettingsService,
  ) {}

  /**
   * Construye el Ticket de Requerimiento de Acceso (TRA) XML para el servicio `wsfe`.
   */
  public buildTraXml(now: Date = new Date()): string {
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
  public signTraToCmsBase64(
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

    if (cert.validity?.notAfter && cert.validity.notAfter.getTime() < Date.now()) {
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

  /**
   * Envía el CMS firmado a AFIP WSAA (`loginCms`) y extrae `token`, `sign` y `expirationTime`.
   */
  public async requestLoginCms(params: {
    isProduction: boolean;
    cert: string;
    privateKey: string;
    timeoutMs?: number;
  }): Promise<WsaaAccessTicket> {
    const wsUrl = params.isProduction
      ? AFIP_URLS.WSAA_PROD
      : AFIP_URLS.WSAA_HOMO;

    const traXml = this.buildTraXml();
    const cmsBase64 = this.signTraToCmsBase64(
      traXml,
      params.cert,
      params.privateKey,
    );

    const soapEnvelope = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsaa="http://wsaa.view.sua.dvadac.desein.afip.gov">
  <soapenv:Header/>
  <soapenv:Body>
    <wsaa:loginCms>
      <wsaa:in0>${cmsBase64}</wsaa:in0>
    </wsaa:loginCms>
  </soapenv:Body>
</soapenv:Envelope>`;

    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      params.timeoutMs ?? 15_000,
    );

    try {
      const res = await fetch(wsUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          SOAPAction: '""',
          'User-Agent': 'JustiMobile-POS-AFIP/1.0',
        },
        body: soapEnvelope,
        signal: controller.signal,
      });

      const xmlText = await res.text();
      const faultMatch = xmlText.match(/<faultstring>([\s\S]*?)<\/faultstring>/i);
      if (!res.ok || faultMatch) {
        const detail = faultMatch
          ? unescapeXmlEntities(faultMatch[1].trim())
          : `HTTP ${res.status} desde AFIP WSAA`;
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
    } catch (err: unknown) {
      if (
        err instanceof BadRequestException ||
        err instanceof ServiceUnavailableException
      ) {
        throw err;
      }
      const isAbort = err instanceof Error && err.name === 'AbortError';
      throw new ServiceUnavailableException(
        `No se pudo comunicar con AFIP WSAA: ${isAbort ? 'Timeout (>15s)' : err instanceof Error ? err.message : 'Error de red'}`,
      );
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Obtiene un Ticket de Acceso (TA) válido: reutiliza el cacheado en DB si aún tiene
   * más de 5 minutos de vigencia y serializa solicitudes simultáneas para evitar `alreadyAuthenticated`.
   */
  async getAccessTicket(
    afip: AfipSettings,
    companyId?: string | null,
  ): Promise<WsaaAccessTicket> {
    if (!afip.cert?.trim() || !afip.privateKey?.trim()) {
      throw new BadRequestException(
        'Falta el certificado digital X.509 o la clave privada de AFIP en Control Master.',
      );
    }

    if (afip.wsaaToken && afip.wsaaSign && afip.wsaaExpiresAt) {
      const expMs = new Date(afip.wsaaExpiresAt).getTime();
      if (!Number.isNaN(expMs) && expMs - Date.now() > TA_SAFETY_MARGIN_MS) {
        return {
          token: afip.wsaaToken,
          sign: afip.wsaaSign,
          expiresAt: new Date(expMs),
        };
      }
    }

    const cuit = cleanCuit(afip.cuit) || 'unknown';
    const lockKey = `${companyId || 'GLOBAL'}:${afip.isProduction ? 'prod' : 'homo'}:${cuit}`;

    const pending = this.inFlightTickets.get(lockKey);
    if (pending) {
      return pending;
    }

    const promise = (async () => {
      const ticket = await this.requestLoginCms({
        isProduction: Boolean(afip.isProduction),
        cert: afip.cert!,
        privateKey: afip.privateKey!,
      });
      await this.persistTicket(ticket, companyId);
      return ticket;
    })().finally(() => {
      this.inFlightTickets.delete(lockKey);
    });

    this.inFlightTickets.set(lockKey, promise);
    return promise;
  }

  private async persistTicket(
    ticket: WsaaAccessTicket,
    companyId?: string | null,
  ): Promise<void> {
    const db = this.connection?.db;
    if (!db) return;

    const updateFields = {
      'afip.wsaaToken': ticket.token,
      'afip.wsaaSign': ticket.sign,
      'afip.wsaaExpiresAt': ticket.expiresAt,
    };

    try {
      let updatedCompany = false;
      if (companyId && Types.ObjectId.isValid(companyId)) {
        const companyDoc = await db
          .collection(COLLECTION_NAMES.COMPANIES)
          .findOne({ _id: new Types.ObjectId(companyId) });
        if (companyDoc?.afip) {
          await db
            .collection(COLLECTION_NAMES.COMPANIES)
            .updateOne(
              { _id: new Types.ObjectId(companyId) },
              { $set: updateFields },
            );
          updatedCompany = true;
          if (companyDoc.isDefault) {
            await db
              .collection(COLLECTION_NAMES.SYSTEM_SETTINGS)
              .updateOne({ key: 'GLOBAL_CONFIG' }, { $set: updateFields });
          }
        }
      }

      if (!updatedCompany) {
        await db
          .collection(COLLECTION_NAMES.SYSTEM_SETTINGS)
          .updateOne({ key: 'GLOBAL_CONFIG' }, { $set: updateFields });
      }

      if (this.settingsService && typeof this.settingsService.getSettings === 'function') {
        await this.settingsService.getSettings(true);
      }
    } catch (err) {
      this.logger.warn(
        `No se pudo persistir el Ticket WSAA en caché DB (continuando con el ticket en memoria): ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }
}
