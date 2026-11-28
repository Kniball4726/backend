import { AfipAlicIva } from '../domain/afip-amounts.calculator';
import { escapeXml, formatArgentinaDateYmd } from '../domain/afip-xml.utils';

export interface AfipVoucherAuthParams {
  isProduction: boolean;
  token: string;
  sign: string;
  cuit: string;
  puntoVenta: number;
  cbteTipo: number;
  timeoutMs?: number;
}

export interface AfipAssociatedVoucher {
  tipo: number;
  ptoVta: number;
  nro: number;
  cuit?: string;
}

export interface AfipRequestCaeParams extends AfipVoucherAuthParams {
  concepto: number;
  docTipo: number;
  docNro: string;
  cbteNumero: number;
  cbteFecha?: Date;
  condicionIvaReceptorId?: number;
  cbtesAsoc?: AfipAssociatedVoucher[];
  impTotal: number;
  impTotConc: number;
  impNeto: number;
  impOpEx: number;
  impTrib: number;
  impIva: number;
  ivaItems: AfipAlicIva[];
}

export function buildSoapEnvelope(bodyInnerXml: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
${bodyInnerXml}
  </soap:Body>
</soap:Envelope>`;
}

export function buildFeDummyBodyXml(): string {
  return '    <FEDummy xmlns="http://ar.gov.afip.dif.FEV1/" />';
}

export function buildLastVoucherBodyXml(params: AfipVoucherAuthParams): string {
  return `    <FECompUltimoAutorizado xmlns="http://ar.gov.afip.dif.FEV1/">
      <Auth>
        <Token>${escapeXml(params.token)}</Token>
        <Sign>${escapeXml(params.sign)}</Sign>
        <Cuit>${escapeXml(params.cuit)}</Cuit>
      </Auth>
      <PtoVta>${params.puntoVenta}</PtoVta>
      <CbteTipo>${params.cbteTipo}</CbteTipo>
    </FECompUltimoAutorizado>`;
}

export function buildRequestCaeBodyXml(params: AfipRequestCaeParams): string {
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

  const cbtesAsocXml =
    params.cbtesAsoc && params.cbtesAsoc.length > 0
      ? `
            <CbtesAsoc>
${params.cbtesAsoc
  .map(
    (c) => `              <CbteAsoc>
                <Tipo>${c.tipo}</Tipo>
                <PtoVta>${c.ptoVta}</PtoVta>
                <Nro>${c.nro}</Nro>${c.cuit ? `\n                <Cuit>${escapeXml(c.cuit)}</Cuit>` : ''}
              </CbteAsoc>`,
  )
  .join('\n')}
            </CbtesAsoc>`
      : '';

  return `    <FECAESolicitar xmlns="http://ar.gov.afip.dif.FEV1/">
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
            <MonCotiz>1</MonCotiz>${condIvaReceptorXml}${cbtesAsocXml}${ivaXml}
          </FECAEDetRequest>
        </FeDetReq>
      </FeCAEReq>
    </FECAESolicitar>`;
}
