import { Injectable, Logger } from '@nestjs/common';
import { fetchWithTimeout } from '../../../common/helpers/http.helper';
import { AFIP_URLS } from '../afip.constants';
import {
  AfipRequestCaeParams,
  AfipVoucherAuthParams,
  buildFeDummyBodyXml,
  buildLastVoucherBodyXml,
  buildRequestCaeBodyXml,
  buildSoapEnvelope,
} from '../builders/afip-wsfe-soap.builder';
import { formatArgentinaDateYmd } from '../domain/afip-xml.utils';
import {
  AfipCaeResult,
  AfipServerStatus,
  parseFeDummyResponse,
  parseLastVoucherResponse,
  parseRequestCaeResponse,
} from '../parsers/afip-wsfe-soap.parser';

export {
  AfipCaeResult,
  AfipRequestCaeParams,
  AfipServerStatus,
  AfipVoucherAuthParams,
  formatArgentinaDateYmd,
};

@Injectable()
export class AfipWsfeService {
  private readonly logger = new Logger(AfipWsfeService.name);

  private async postSoap(
    isProduction: boolean,
    soapAction: string,
    bodyInnerXml: string,
    timeoutMs = 15_000,
  ): Promise<{
    ok: boolean;
    status: number;
    xmlText: string;
    latencyMs: number;
    wsUrl: string;
  }> {
    const wsUrl = isProduction ? AFIP_URLS.WSFE_PROD : AFIP_URLS.WSFE_HOMO;
    const { response, latencyMs } = await fetchWithTimeout(
      wsUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          SOAPAction: soapAction,
          'User-Agent': 'JustiMobile-POS-AFIP/1.0',
        },
        body: buildSoapEnvelope(bodyInnerXml),
      },
      timeoutMs,
    );

    const xmlText = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      xmlText,
      latencyMs,
      wsUrl,
    };
  }

  /**
   * Ejecuta el método FEDummy en el Web Service de Facturación Electrónica de AFIP (WSFEv1).
   * Comprueba el estado de salud de AppServer, DbServer y AuthServer.
   */
  async checkDummy(
    isProduction: boolean,
    timeoutMs = 15_000,
  ): Promise<AfipServerStatus> {
    const { ok, status, xmlText, latencyMs, wsUrl } = await this.postSoap(
      isProduction,
      'http://ar.gov.afip.dif.FEV1/FEDummy',
      buildFeDummyBodyXml(),
      timeoutMs,
    );

    const result = parseFeDummyResponse({ ok, status, xmlText, latencyMs });
    if (!result.isAllOk && result.errorDetail) {
      this.logger.warn(
        `FEDummy respondió con error (${wsUrl}): ${result.errorDetail}`,
      );
    }
    return result;
  }

  /**
   * Consulta en AFIP WSFEv1 el último número de comprobante autorizado (`FECompUltimoAutorizado`).
   */
  async getLastAuthorizedVoucher(
    params: AfipVoucherAuthParams,
  ): Promise<number> {
    const { ok, status, xmlText } = await this.postSoap(
      params.isProduction,
      'http://ar.gov.afip.dif.FEV1/FECompUltimoAutorizado',
      buildLastVoucherBodyXml(params),
      params.timeoutMs ?? 15_000,
    );

    return parseLastVoucherResponse({ ok, status, xmlText });
  }

  /**
   * Solicita autorización electrónica y CAE a AFIP WSFEv1 (`FECAESolicitar`).
   */
  async requestCae(params: AfipRequestCaeParams): Promise<AfipCaeResult> {
    const { ok, status, xmlText } = await this.postSoap(
      params.isProduction,
      'http://ar.gov.afip.dif.FEV1/FECAESolicitar',
      buildRequestCaeBodyXml(params),
      params.timeoutMs ?? 20_000,
    );

    return parseRequestCaeResponse({
      ok,
      status,
      xmlText,
      fallbackCbteNumero: params.cbteNumero,
    });
  }
}
