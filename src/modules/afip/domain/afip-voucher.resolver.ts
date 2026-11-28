import { BadRequestException } from '@nestjs/common';
import { AfipSettings } from '../../master/services/settings.service';
import { SaleAfipInvoice } from '../../sales/schemas/sale.schema';
import { AFIP_CBTE_TIPO, AFIP_DOC_TIPO } from '../afip.constants';
import {
  AfipAssociatedVoucher,
  AfipRequestCaeParams,
} from '../builders/afip-wsfe-soap.builder';
import { WsaaAccessTicket } from '../builders/afip-wsaa-cms.helper';
import { AfipCaeResult } from '../parsers/afip-wsfe-soap.parser';
import {
  calculateAfipAmounts,
  resolveCondicionIvaReceptorId,
} from './afip-amounts.calculator';
import { cleanCuit, validateCuit } from './afip-cuit.validator';
import { generateAfipQrUrl } from './afip-qr.generator';

export interface ValidatedAfipEmissionConfig {
  cuitEmpresa: string;
  ptoVta: number;
  isProduction: boolean;
  defaultConcepto: number;
  defaultCbteTipo: number;
}

/**
 * Resuelve el tipo de comprobante AFIP (1: Factura A, 6: Factura B, 11: Factura C)
 * según la condición de IVA del cliente o configuración por defecto.
 */
export function resolveCbteTipo(
  condicionIva?: string | null,
  defaultCbteTipo: number = AFIP_CBTE_TIPO.FACTURA_B,
): number {
  if (!condicionIva) return defaultCbteTipo;
  const cond = condicionIva.toUpperCase().trim();
  if (cond.includes('INSCRIPTO') || cond.includes('RESPONSABLE')) {
    return AFIP_CBTE_TIPO.FACTURA_A;
  }
  if (cond.includes('MONOTRIBUTO')) {
    return AFIP_CBTE_TIPO.FACTURA_C;
  }
  return AFIP_CBTE_TIPO.FACTURA_B;
}

/**
 * Resuelve el tipo de Nota de Crédito AFIP correspondiente a una factura emitida
 * (1 Factura A -> 3 NC A; 6 Factura B -> 8 NC B; 11 Factura C -> 13 NC C).
 */
export function resolveCreditNoteCbteTipo(originalCbteTipo: number): number {
  if (originalCbteTipo === AFIP_CBTE_TIPO.FACTURA_A) {
    return AFIP_CBTE_TIPO.NOTA_CREDITO_A;
  }
  if (originalCbteTipo === AFIP_CBTE_TIPO.FACTURA_C) {
    return AFIP_CBTE_TIPO.NOTA_CREDITO_C;
  }
  return AFIP_CBTE_TIPO.NOTA_CREDITO_B;
}

/**
 * Normaliza tipo y número de documento del receptor según normativa AFIP.
 */
export function resolveRecipientDocument(options?: {
  docTipo?: number;
  docNro?: string;
}): { docTipo: number; docNro: string } {
  const rawDocNro = cleanCuit(options?.docNro) || '0';
  let docTipo = options?.docTipo ?? AFIP_DOC_TIPO.CONSUMIDOR_FINAL;
  let docNro = rawDocNro;

  if (!options?.docTipo && rawDocNro !== '0') {
    docTipo =
      rawDocNro.length === 11 ? AFIP_DOC_TIPO.CUIT : AFIP_DOC_TIPO.DNI;
  }
  if (docTipo === AFIP_DOC_TIPO.CONSUMIDOR_FINAL) {
    docNro = '0';
  }

  return { docTipo, docNro };
}

/**
 * Valida reglas fiscales mínimas previas a llamar a WSFEv1
 * (ej. Factura A exige CUIT receptor válido de 11 dígitos).
 */
export function assertValidRecipientForVoucher(params: {
  cbteTipo: number;
  docTipo: number;
  docNro: string;
}): void {
  if (params.cbteTipo === AFIP_CBTE_TIPO.FACTURA_A) {
    const cleaned = cleanCuit(params.docNro);
    if (
      params.docTipo !== AFIP_DOC_TIPO.CUIT ||
      !cleaned ||
      !validateCuit(cleaned)
    ) {
      throw new BadRequestException(
        'Para emitir Factura A (Responsable Inscripto) es obligatorio indicar un CUIT receptor válido de 11 dígitos.',
      );
    }
  }
}

/**
 * Valida que los parámetros críticos de emisión AFIP (CUIT, certificado y clave) existan y sean válidos.
 */
export function validateAfipEmissionConfig(
  afip: AfipSettings,
): ValidatedAfipEmissionConfig {
  const cuitEmpresa = cleanCuit(afip.cuit);
  if (!cuitEmpresa || !validateCuit(cuitEmpresa)) {
    throw new BadRequestException(
      'El CUIT configurado para AFIP en Control Master es inválido o está vacío.',
    );
  }

  if (!afip.cert?.trim() || !afip.privateKey?.trim()) {
    throw new BadRequestException(
      'Falta cargar el certificado X.509 y la clave privada de AFIP en Control Master.',
    );
  }

  return {
    cuitEmpresa,
    ptoVta: afip.puntoVenta ?? 1,
    isProduction: Boolean(afip.isProduction),
    defaultConcepto: afip.defaultConcepto ?? 1,
    defaultCbteTipo: afip.defaultCbteTipo ?? AFIP_CBTE_TIPO.FACTURA_B,
  };
}

/**
 * Construye el subdocumento fiscal `SaleAfipInvoice` incluyendo la URL de QR RG 4291/2018.
 */
export function buildSaleAfipInvoice(params: {
  cuitEmpresa: string;
  cbteTipo: number;
  ptoVta: number;
  docTipo: number;
  docNro: string;
  totalCents: number;
  caeResult: AfipCaeResult;
  emittedAt: Date;
}): SaleAfipInvoice {
  const qrUrl = generateAfipQrUrl({
    cuit: params.cuitEmpresa,
    cbteTipo: params.cbteTipo,
    ptoVta: params.ptoVta,
    cbteNro: params.caeResult.cbteNumero,
    importeCents: params.totalCents,
    fecha: params.emittedAt,
    docTipo: params.docTipo,
    docNro: params.docNro,
    cae: params.caeResult.cae,
  });

  return {
    cae: params.caeResult.cae,
    caeVto: params.caeResult.caeVto,
    cbteTipo: params.cbteTipo,
    puntoVenta: params.ptoVta,
    cbteNumero: params.caeResult.cbteNumero,
    docTipo: params.docTipo,
    docNro: params.docNro,
    qrData: qrUrl,
    emitidoAt: params.emittedAt,
  };
}

/**
 * Arma el payload completo para solicitar el CAE (`FECAESolicitar`) a partir de la venta y el ticket WSAA.
 */
export function buildRequestCaeParams(params: {
  config: ValidatedAfipEmissionConfig;
  ticket: WsaaAccessTicket;
  sale: Record<string, any>;
  cbteTipo: number;
  docTipo: number;
  docNro: string;
  cbteNumero: number;
  condicionIva?: string | null;
  cbtesAsoc?: AfipAssociatedVoucher[];
  now: Date;
}): AfipRequestCaeParams {
  const {
    config,
    ticket,
    sale,
    cbteTipo,
    docTipo,
    docNro,
    cbteNumero,
    cbtesAsoc,
    now,
  } = params;
  const amounts = calculateAfipAmounts({
    totalCents: Number(sale.totalCents) || 0,
    taxCents: Number(sale.taxCents) || 0,
    cbteTipo,
    items: Array.isArray(sale.items) ? sale.items : [],
  });

  return {
    isProduction: config.isProduction,
    token: ticket.token,
    sign: ticket.sign,
    cuit: config.cuitEmpresa,
    puntoVenta: config.ptoVta,
    cbteTipo,
    concepto: config.defaultConcepto,
    docTipo,
    docNro,
    cbteNumero,
    cbteFecha: now,
    condicionIvaReceptorId: resolveCondicionIvaReceptorId({
      cbteTipo,
      docTipo,
      condicionIva: params.condicionIva,
    }),
    ...(cbtesAsoc && cbtesAsoc.length > 0 ? { cbtesAsoc } : {}),
    ...amounts,
  };
}
