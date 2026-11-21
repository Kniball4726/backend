import { Logger } from '@nestjs/common';
import { AFIP_URLS } from '../../afip/afip.constants';
import { AfipServerStatus } from '../../afip/services/afip-wsfe.service';
import { AfipSettings } from './master-settings.types';

export interface TestAfipConnectionResult {
  success: boolean;
  message: string;
  environment: 'Homologación (Testing)' | 'Producción';
  cuit: string | null;
  servers?: {
    appServer: string;
    dbServer: string;
    authServer: string;
  };
  diagnostics?: {
    cuitValid: boolean;
    hasCert: boolean;
    hasPrivateKey: boolean;
    latencyMs?: number;
  };
}

export function buildAfipTestSuccessResult(params: {
  dummyResult: AfipServerStatus;
  isProduction: boolean;
  cleanedCuit: string;
  cuitValid: boolean;
  rawSettings: AfipSettings | null;
}): TestAfipConnectionResult {
  const { dummyResult, isProduction, cleanedCuit, cuitValid, rawSettings } =
    params;
  const envName = isProduction ? 'Producción' : 'Homologación (Testing)';
  const failureDetail = dummyResult.errorDetail
    ? ` Detalle: ${dummyResult.errorDetail}.`
    : '';

  return {
    success: dummyResult.isAllOk,
    message: dummyResult.isAllOk
      ? `Conexión exitosa con AFIP / ARCA (${envName}) en ${dummyResult.latencyMs}ms. Todos los servidores operativos.`
      : `AFIP (${envName}) respondió con error o estado incompleto: AppServer=${dummyResult.appServer}, DbServer=${dummyResult.dbServer}, AuthServer=${dummyResult.authServer}.${failureDetail}`,
    environment: envName,
    cuit: cleanedCuit || null,
    servers: {
      appServer: dummyResult.appServer,
      dbServer: dummyResult.dbServer,
      authServer: dummyResult.authServer,
    },
    diagnostics: {
      cuitValid,
      hasCert: Boolean(rawSettings?.cert),
      hasPrivateKey: Boolean(rawSettings?.privateKey),
      latencyMs: dummyResult.latencyMs,
    },
  };
}

export function buildAfipTestFailureResult(params: {
  err: unknown;
  isProduction: boolean;
  cleanedCuit: string;
  cuitValid: boolean;
  rawSettings: AfipSettings | null;
  latencyMs: number;
  logger?: Logger;
}): TestAfipConnectionResult {
  const {
    err,
    isProduction,
    cleanedCuit,
    cuitValid,
    rawSettings,
    latencyMs,
    logger,
  } = params;
  const wsUrl = isProduction ? AFIP_URLS.WSFE_PROD : AFIP_URLS.WSFE_HOMO;
  const envName = isProduction ? 'Producción' : 'Homologación (Testing)';
  const isAbort = (err as Error)?.name === 'AbortError';
  const errMsg = err instanceof Error ? err.message : 'Error de red';

  logger?.warn(
    `Prueba de conexión AFIP a ${wsUrl} finalizó con estado: ${errMsg}`,
  );

  return {
    success: false,
    message: cuitValid
      ? `No se pudo conectar con AFIP / ARCA (${envName}): ${isAbort ? 'Timeout de respuesta (>15s)' : errMsg}. El CUIT ingresado es válido.`
      : `No se pudo conectar con AFIP / ARCA (${envName}): ${isAbort ? 'Timeout de respuesta (>15s)' : errMsg}. Además, el CUIT ingresado no es válido o está incompleto.`,
    environment: envName,
    cuit: cleanedCuit || null,
    servers: {
      appServer: cuitValid ? 'UNREACHABLE' : 'ERROR',
      dbServer: cuitValid ? 'UNREACHABLE' : 'ERROR',
      authServer: cuitValid ? 'UNREACHABLE' : 'ERROR',
    },
    diagnostics: {
      cuitValid,
      hasCert: Boolean(rawSettings?.cert),
      hasPrivateKey: Boolean(rawSettings?.privateKey),
      latencyMs,
    },
  };
}
