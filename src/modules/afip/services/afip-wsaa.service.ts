import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { fetchWithTimeout } from '../../../common/helpers/http.helper';
import { AfipSettings, SettingsService } from '../../master/services/settings.service';
import { AFIP_URLS } from '../afip.constants';
import {
  WsaaAccessTicket,
  buildLoginCmsSoapEnvelope,
  buildTraXml as buildTraXmlHelper,
  parseLoginCmsResponse,
  signTraToCmsBase64 as signTraToCmsBase64Helper,
} from '../builders/afip-wsaa-cms.helper';
import { cleanCuit } from '../domain/afip-cuit.validator';
import { formatArgentinaIso } from '../domain/afip-xml.utils';
import {
  getCachedWsaaTicket,
  persistWsaaTicket,
} from '../helpers/afip-wsaa-ticket.store';

export { WsaaAccessTicket, formatArgentinaIso };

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
    return buildTraXmlHelper(now);
  }

  /**
   * Firma el TRA XML en formato CMS / PKCS#7 SignedData (non-detached) codificado en Base64.
   */
  public signTraToCmsBase64(
    traXml: string,
    certPem: string,
    privateKeyPem: string,
  ): string {
    return signTraToCmsBase64Helper(traXml, certPem, privateKeyPem);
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
    const wsUrl = params.isProduction ? AFIP_URLS.WSAA_PROD : AFIP_URLS.WSAA_HOMO;
    const cmsBase64 = this.signTraToCmsBase64(
      this.buildTraXml(),
      params.cert,
      params.privateKey,
    );

    try {
      const { response } = await fetchWithTimeout(
        wsUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            SOAPAction: '""',
            'User-Agent': 'JustiMobile-POS-AFIP/1.0',
          },
          body: buildLoginCmsSoapEnvelope(cmsBase64),
        },
        params.timeoutMs ?? 15_000,
      );

      const xmlText = await response.text();
      return parseLoginCmsResponse({ ok: response.ok, status: response.status, xmlText });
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

    const cached = getCachedWsaaTicket(
      afip,
      Date.now(),
      companyId,
    );
    if (cached) return cached;

    const cuit = cleanCuit(afip.cuit) || 'unknown';
    const lockKey = `${companyId || 'GLOBAL'}:${afip.isProduction ? 'prod' : 'homo'}:${cuit}`;
    const pending = this.inFlightTickets.get(lockKey);
    if (pending) return pending;

    const promise = (async () => {
      const ticket = await this.requestLoginCms({
        isProduction: Boolean(afip.isProduction),
        cert: afip.cert!,
        privateKey: afip.privateKey!,
      });
      await persistWsaaTicket({
        connection: this.connection,
        settingsService: this.settingsService,
        logger: this.logger,
        ticket,
        companyId,
      });
      return ticket;
    })().finally(() => {
      this.inFlightTickets.delete(lockKey);
    });

    this.inFlightTickets.set(lockKey, promise);
    return promise;
  }
}
