import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AFIP_URLS } from '../afip.constants';
import { AfipAlicIva } from '../domain/afip-amounts.calculator';

export interface AfipServerStatus {
  appServer: string;
  dbServer: string;
  authServer: string;
  latencyMs: number;
  isAllOk: boolean;
  errorDetail?: string;
}

export interface AfipVoucherAuthParams {
  isProduction: boolean;
  token: string;
  sign: string;
  cuit: string;
  puntoVenta: number;
  cbteTipo: number;
  timeoutMs?: number;
}

export interface AfipRequestCaeParams extends AfipVoucherAuthParams {
  concepto: number;
  docTipo: number;
  docNro: string;
  cbteNumero: number;
  cbteFecha?: Date;
  condicionIvaReceptorId?: number;
  impTotal: number;
  impTotConc: number;
  impNeto: number;
  impOpEx: number;
  impTrib: number;
  impIva: number;
  ivaItems: AfipAlicIva[];
}

export interface AfipCaeResult {
  cae: string;
  caeVto: string;
  cbteNumero: number;
  resultado: string;
  observations: string[];
}

export function formatArgentinaDateYmd(date: Date): string {
  const ar = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  return ar.toISOString().slice(0, 10).replace(/-/g, '');
}

function escapeXml(val: string): string {
  return val
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function extractAfipTagMessages(xml: string, itemTag: 'Err' | 'Obs'): string[] {
  const regex = new RegExp(`<${itemTag}>([\\s\\S]*?)<\\/${itemTag}>`, 'gi');
  const messages: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    const block = match[1];
    const code = block.match(/<Code>([\s\S]*?)<\/Code>/i)?.[1]?.trim();
    const msg = block.match(/<Msg>([\s\S]*?)<\/Msg>/i)?.[1]?.trim();
    if (code || msg) {
      messages.push(code ? `[${code}] ${msg || ''}`.trim() : msg!);
    }
  }
  return messages;
}

@Injectable()
export class AfipWsfeService {
  private readonly logger = new Logger(AfipWsfeService.name);

  private async postSoap(
    isProduction: boolean,
    soapAction: string,
    bodyInnerXml: string,
    timeoutMs = 15_000,
  ): Promise<{ ok: boolean; status: number; xmlText: string; latencyMs: number; wsUrl: string }> {
    const wsUrl = isProduction ? AFIP_URLS.WSFE_PROD : AFIP_URLS.WSFE_HOMO;
    const soapEnvelope = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
${bodyInnerXml}
  </soap:Body>
</soap:Envelope>`;

    const startTime = Date.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(wsUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          SOAPAction: soapAction,
          'User-Agent': 'JustiMobile-POS-AFIP/1.0',
        },
        body: soapEnvelope,
        signal: controller.signal,
      });

      const latencyMs = Date.now() - startTime;
      const xmlText = await res.text();
      return { ok: res.ok, status: res.status, xmlText, latencyMs, wsUrl };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Ejecuta el método FEDummy en el Web Service de Facturación Electrónica de AFIP (WSFEv1).
   * Comprueba el estado de salud de AppServer, DbServer y AuthServer.
   */
  async checkDummy(isProduction: boolean, timeoutMs = 15_000): Promise<AfipServerStatus> {
    const { ok, status, xmlText, latencyMs, wsUrl } = await this.postSoap(
      isProduction,
      'http://ar.gov.afip.dif.FEV1/FEDummy',
      '    <FEDummy xmlns="http://ar.gov.afip.dif.FEV1/" />',
      timeoutMs,
    );

    const faultMatch = xmlText.match(/<faultstring>([\s\S]*?)<\/faultstring>/i);
    if (!ok || faultMatch) {
      const errorDetail = faultMatch
        ? faultMatch[1].trim()
        : `HTTP ${status} desde AFIP WSFEv1`;
      this.logger.warn(`FEDummy respondió con error (${wsUrl}): ${errorDetail}`);
      return {
        appServer: 'ERROR',
        dbServer: 'ERROR',
        authServer: 'ERROR',
        latencyMs,
        isAllOk: false,
        errorDetail,
      };
    }

    const appMatch = xmlText.match(/<AppServer>(.*?)<\/AppServer>/i);
    const dbMatch = xmlText.match(/<DbServer>(.*?)<\/DbServer>/i);
    const authMatch = xmlText.match(/<AuthServer>(.*?)<\/AuthServer>/i);

    if (!appMatch || !dbMatch || !authMatch) {
      this.logger.warn(
        `FEDummy devolvió respuesta XML sin nodos de estado esperados (${wsUrl}).`,
      );
      return {
        appServer: appMatch ? appMatch[1].trim() : 'UNKNOWN',
        dbServer: dbMatch ? dbMatch[1].trim() : 'UNKNOWN',
        authServer: authMatch ? authMatch[1].trim() : 'UNKNOWN',
        latencyMs,
        isAllOk: false,
        errorDetail: 'Respuesta XML inesperada sin nodos AppServer/DbServer/AuthServer',
      };
    }

    const appServer = appMatch[1].trim();
    const dbServer = dbMatch[1].trim();
    const authServer = authMatch[1].trim();
    const isAllOk =
      appServer === 'OK' && dbServer === 'OK' && authServer === 'OK';

    return {
      appServer,
      dbServer,
      authServer,
      latencyMs,
      isAllOk,
    };
  }

  /**
   * Consulta en AFIP WSFEv1 el último número de comprobante autorizado (`FECompUltimoAutorizado`).
   */
  async getLastAuthorizedVoucher(params: AfipVoucherAuthParams): Promise<number> {
    const bodyXml = `    <FECompUltimoAutorizado xmlns="http://ar.gov.afip.dif.FEV1/">
      <Auth>
        <Token>${escapeXml(params.token)}</Token>
        <Sign>${escapeXml(params.sign)}</Sign>
        <Cuit>${escapeXml(params.cuit)}</Cuit>
      </Auth>
      <PtoVta>${params.puntoVenta}</PtoVta>
      <CbteTipo>${params.cbteTipo}</CbteTipo>
    </FECompUltimoAutorizado>`;

    const { ok, status, xmlText } = await this.postSoap(
      params.isProduction,
      'http://ar.gov.afip.dif.FEV1/FECompUltimoAutorizado',
      bodyXml,
      params.timeoutMs ?? 15_000,
    );

    const faultMatch = xmlText.match(/<faultstring>([\s\S]*?)<\/faultstring>/i);
    if (!ok || faultMatch) {
      throw new ServiceUnavailableException(
        `Error en AFIP FECompUltimoAutorizado: ${faultMatch ? faultMatch[1].trim() : `HTTP ${status}`}`,
      );
    }

    const errors = extractAfipTagMessages(xmlText, 'Err');
    if (errors.length > 0) {
      throw new BadRequestException(
        `AFIP rechazó FECompUltimoAutorizado: ${errors.join(' | ')}`,
      );
    }

    const nroMatch = xmlText.match(/<CbteNro>(\d+)<\/CbteNro>/i);
    if (!nroMatch) {
      throw new ServiceUnavailableException(
        'AFIP FECompUltimoAutorizado no devolvió el número de último comprobante.',
      );
    }

    return Number(nroMatch[1]);
  }

  /**
   * Solicita autorización electrónica y CAE a AFIP WSFEv1 (`FECAESolicitar`).
   */
  async requestCae(params: AfipRequestCaeParams): Promise<AfipCaeResult> {
    const cbteFch = formatArgentinaDateYmd(params.cbteFecha ?? new Date());
    const serviceDatesXml =
      params.concepto === 2 || params.concepto === 3
        ? `
            <FchServDesde>${cbteFch}</FchServDesde>
            <FchServHasta>${cbteFch}</FchServHasta>
            <FchVtoPago>${cbteFch}</FchVtoPago>`
        : '';

    const ivaXml =
      params.ivaItems.length > 0
        ? `
            <Iva>
${params.ivaItems
  .map(
    (a) => `              <AlicIva>
                <Id>${a.id}</Id>
                <BaseImp>${a.baseImp.toFixed(2)}</BaseImp>
                <Importe>${a.importe.toFixed(2)}</Importe>
              </AlicIva>`,
  )
  .join('\n')}
            </Iva>`
        : '';

    const condIvaReceptorXml =
      params.condicionIvaReceptorId !== undefined
        ? `\n            <CondicionIVAReceptorId>${params.condicionIvaReceptorId}</CondicionIVAReceptorId>`
        : '';

    const bodyXml = `    <FECAESolicitar xmlns="http://ar.gov.afip.dif.FEV1/">
      <Auth>
        <Token>${escapeXml(params.token)}</Token>
        <Sign>${escapeXml(params.sign)}</Sign>
        <Cuit>${escapeXml(params.cuit)}</Cuit>
      </Auth>
      <FeCAEReq>
        <FeCabReq>
          <CantReg>1</CantReg>
          <PtoVta>${params.puntoVenta}</PtoVta>
          <CbteTipo>${params.cbteTipo}</CbteTipo>
        </FeCabReq>
        <FeDetReq>
          <FECAEDetRequest>
            <Concepto>${params.concepto}</Concepto>
            <DocTipo>${params.docTipo}</DocTipo>
            <DocNro>${escapeXml(params.docNro)}</DocNro>
            <CbteDesde>${params.cbteNumero}</CbteDesde>
            <CbteHasta>${params.cbteNumero}</CbteHasta>
            <CbteFch>${cbteFch}</CbteFch>
            <ImpTotal>${params.impTotal.toFixed(2)}</ImpTotal>
            <ImpTotConc>${params.impTotConc.toFixed(2)}</ImpTotConc>
            <ImpNeto>${params.impNeto.toFixed(2)}</ImpNeto>
            <ImpOpEx>${params.impOpEx.toFixed(2)}</ImpOpEx>
            <ImpTrib>${params.impTrib.toFixed(2)}</ImpTrib>
            <ImpIVA>${params.impIva.toFixed(2)}</ImpIVA>${serviceDatesXml}
            <MonId>PES</MonId>
            <MonCotiz>1</MonCotiz>${condIvaReceptorXml}${ivaXml}
          </FECAEDetRequest>
        </FeDetReq>
      </FeCAEReq>
    </FECAESolicitar>`;

    const { ok, status, xmlText } = await this.postSoap(
      params.isProduction,
      'http://ar.gov.afip.dif.FEV1/FECAESolicitar',
      bodyXml,
      params.timeoutMs ?? 20_000,
    );

    const faultMatch = xmlText.match(/<faultstring>([\s\S]*?)<\/faultstring>/i);
    if (!ok || faultMatch) {
      throw new ServiceUnavailableException(
        `Error en AFIP FECAESolicitar: ${faultMatch ? faultMatch[1].trim() : `HTTP ${status}`}`,
      );
    }

    const errors = extractAfipTagMessages(xmlText, 'Err');
    const observations = extractAfipTagMessages(xmlText, 'Obs');
    const resultado =
      xmlText.match(/<Resultado>([A-Z])<\/Resultado>/i)?.[1]?.toUpperCase() || 'R';
    const cae = xmlText.match(/<CAE>(\d+)<\/CAE>/i)?.[1]?.trim() || '';
    const caeVto = xmlText.match(/<CAEFchVto>(\d+)<\/CAEFchVto>/i)?.[1]?.trim() || '';
    const cbteDesde = Number(
      xmlText.match(/<CbteDesde>(\d+)<\/CbteDesde>/i)?.[1] || params.cbteNumero,
    );

    if (resultado !== 'A' || !cae) {
      const reasons = [...errors, ...observations];
      throw new BadRequestException(
        `AFIP rechazó la emisión del comprobante (${resultado}): ${
          reasons.length > 0 ? reasons.join(' | ') : 'Sin detalle devuelto por AFIP'
        }`,
      );
    }

    return {
      cae,
      caeVto,
      cbteNumero: cbteDesde,
      resultado,
      observations,
    };
  }
}
