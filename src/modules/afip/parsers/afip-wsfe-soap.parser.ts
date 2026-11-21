import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  extractAfipTagMessages,
  extractSoapFault,
} from '../domain/afip-xml.utils';

export interface AfipServerStatus {
  appServer: string;
  dbServer: string;
  authServer: string;
  latencyMs: number;
  isAllOk: boolean;
  errorDetail?: string;
}

export interface AfipCaeResult {
  cae: string;
  caeVto: string;
  cbteNumero: number;
  resultado: string;
  observations: string[];
}

export function parseFeDummyResponse(params: {
  ok: boolean;
  status: number;
  xmlText: string;
  latencyMs: number;
}): AfipServerStatus {
  const { ok, status, xmlText, latencyMs } = params;
  const fault = extractSoapFault(xmlText);
  if (!ok || fault !== null) {
    const errorDetail =
      fault !== null ? fault : `HTTP ${status} desde AFIP WSFEv1`;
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
    return {
      appServer: appMatch ? appMatch[1].trim() : 'UNKNOWN',
      dbServer: dbMatch ? dbMatch[1].trim() : 'UNKNOWN',
      authServer: authMatch ? authMatch[1].trim() : 'UNKNOWN',
      latencyMs,
      isAllOk: false,
      errorDetail:
        'Respuesta XML inesperada sin nodos AppServer/DbServer/AuthServer',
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

export function parseLastVoucherResponse(params: {
  ok: boolean;
  status: number;
  xmlText: string;
}): number {
  const { ok, status, xmlText } = params;
  const fault = extractSoapFault(xmlText);
  if (!ok || fault !== null) {
    throw new ServiceUnavailableException(
      `Error en AFIP FECompUltimoAutorizado: ${fault !== null ? fault : `HTTP ${status}`}`,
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

export function parseRequestCaeResponse(params: {
  ok: boolean;
  status: number;
  xmlText: string;
  fallbackCbteNumero: number;
}): AfipCaeResult {
  const { ok, status, xmlText, fallbackCbteNumero } = params;
  const fault = extractSoapFault(xmlText);
  if (!ok || fault !== null) {
    throw new ServiceUnavailableException(
      `Error en AFIP FECAESolicitar: ${fault !== null ? fault : `HTTP ${status}`}`,
    );
  }

  const errors = extractAfipTagMessages(xmlText, 'Err');
  const observations = extractAfipTagMessages(xmlText, 'Obs');
  const resultado =
    xmlText.match(/<Resultado>([A-Z])<\/Resultado>/i)?.[1]?.toUpperCase() || 'R';
  const cae = xmlText.match(/<CAE>(\d+)<\/CAE>/i)?.[1]?.trim() || '';
  const caeVto =
    xmlText.match(/<CAEFchVto>(\d+)<\/CAEFchVto>/i)?.[1]?.trim() || '';
  const cbteDesde = Number(
    xmlText.match(/<CbteDesde>(\d+)<\/CbteDesde>/i)?.[1] || fallbackCbteNumero,
  );

  if (resultado !== 'A' || !cae) {
    const reasons = [...errors, ...observations];
    throw new BadRequestException(
      `AFIP rechazó la emisión del comprobante (${resultado}): ${
        reasons.length > 0
          ? reasons.join(' | ')
          : 'Sin detalle devuelto por AFIP'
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
