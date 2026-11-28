import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Types } from 'mongoose';
import * as forge from 'node-forge';
import {
  decryptSecret,
  isEncryptedSecret,
} from '../../common/helpers/crypto.helper';
import { AFIP_CBTE_TIPO, AFIP_DOC_TIPO, AFIP_URLS } from './afip.constants';
import { buildRequestCaeBodyXml } from './builders/afip-wsfe-soap.builder';
import {
  calculateAfipAmounts,
  resolveCondicionIvaReceptorId,
} from './domain/afip-amounts.calculator';
import { cleanCuit, validateCuit } from './domain/afip-cuit.validator';
import { generateAfipQrPayload, generateAfipQrUrl } from './domain/afip-qr.generator';
import { resolveCreditNoteCbteTipo } from './domain/afip-voucher.resolver';
import { AfipInvoiceService } from './services/afip-invoice.service';
import { AfipWsaaService, formatArgentinaIso } from './services/afip-wsaa.service';
import { AfipWsfeService, formatArgentinaDateYmd } from './services/afip-wsfe.service';

function createTestCertPair(expired = false): { certPem: string; keyPem: string } {
  const keys = forge.pki.rsa.generateKeyPair(1024);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  const now = Date.now();
  cert.validity.notBefore = new Date(now - 2 * 24 * 60 * 60 * 1000);
  cert.validity.notAfter = expired
    ? new Date(now - 60 * 60 * 1000)
    : new Date(now + 30 * 24 * 60 * 60 * 1000);
  const attrs = [{ name: 'commonName', value: 'justimobile-test' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    certPem: forge.pki.certificateToPem(cert),
    keyPem: forge.pki.privateKeyToPem(keys.privateKey),
  };
}

describe('AFIP / ARCA Module', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('AfipWsfeService.checkDummy (SOAP FEDummy)', () => {
    it('debe reportar isAllOk=true cuando AppServer, DbServer y AuthServer responden OK', async () => {
      const xml = `<?xml version="1.0" encoding="utf-8"?>
        <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
          <soap:Body><FEDummyResponse><FEDummyResult>
            <AppServer>OK</AppServer><DbServer>OK</DbServer><AuthServer>OK</AuthServer>
          </FEDummyResult></FEDummyResponse></soap:Body>
        </soap:Envelope>`;

      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => xml,
      } as Response);

      const svc = new AfipWsfeService();
      const status = await svc.checkDummy(false);

      expect(fetchSpy).toHaveBeenCalledWith(
        AFIP_URLS.WSFE_HOMO,
        expect.objectContaining({ method: 'POST' }),
      );
      expect(status).toMatchObject({
        appServer: 'OK',
        dbServer: 'OK',
        authServer: 'OK',
        isAllOk: true,
      });
    });

    it('debe marcar isAllOk=false si algún nodo viene en NO', async () => {
      const xml = `<FEDummyResult><AppServer>OK</AppServer><DbServer>NO</DbServer><AuthServer>OK</AuthServer></FEDummyResult>`;
      jest.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => xml,
      } as Response);

      const status = await new AfipWsfeService().checkDummy(false);
      expect(status.isAllOk).toBe(false);
      expect(status.dbServer).toBe('NO');
    });

    it('NO debe devolver OK falso cuando la respuesta HTTP falla o faltan nodos XML', async () => {
      jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: false,
        status: 502,
        text: async () => '<html>Bad Gateway</html>',
      } as Response);

      const errStatus = await new AfipWsfeService().checkDummy(false);
      expect(errStatus.isAllOk).toBe(false);
      expect(errStatus.appServer).toBe('ERROR');
      expect(errStatus.errorDetail).toContain('HTTP 502');

      jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '<soap:Envelope><soap:Body /></soap:Envelope>',
      } as Response);

      const unknownStatus = await new AfipWsfeService().checkDummy(true);
      expect(unknownStatus.isAllOk).toBe(false);
      expect(unknownStatus.appServer).toBe('UNKNOWN');
      expect(unknownStatus.errorDetail).toContain('Respuesta XML inesperada');
    });

    it('debe detectar SOAP Faults explícitamente', async () => {
      const faultXml = `<soap:Fault><faultstring>Service unavailable</faultstring></soap:Fault>`;
      jest.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => faultXml,
      } as Response);

      const status = await new AfipWsfeService().checkDummy(false);
      expect(status.isAllOk).toBe(false);
      expect(status.appServer).toBe('ERROR');
      expect(status.errorDetail).toBe('Service unavailable');
    });
  });

  describe('AfipWsaaService (TRA, firma PKCS#7/CMS y Ticket de Acceso)', () => {
    it('debe generar TRA en horario -03:00 y firmarlo en CMS/PKCS#7 válido con node-forge', () => {
      const { certPem, keyPem } = createTestCertPair();
      const wsaa = new AfipWsaaService();

      const now = new Date('2026-11-20T23:00:00Z'); // 20:00 AR
      expect(formatArgentinaIso(now)).toBe('2026-11-20T20:00:00-03:00');
      expect(formatArgentinaDateYmd(now)).toBe('20261120');

      const tra = wsaa.buildTraXml(now);
      expect(tra).toContain('<service>wsfe</service>');
      expect(tra).toContain('<generationTime>2026-11-20T19:55:00-03:00</generationTime>');

      const cmsB64 = wsaa.signTraToCmsBase64(tra, certPem, keyPem);
      const derBytes = forge.util.decode64(cmsB64);
      const parsed = forge.pkcs7.messageFromAsn1(
        forge.asn1.fromDer(derBytes),
      ) as forge.pkcs7.PkcsSignedData & {
        rawCapture?: { content?: { value?: Array<{ value?: string }> } };
      };
      expect(parsed.certificates).toHaveLength(1);
      const embeddedXml = parsed.rawCapture?.content?.value?.[0]?.value || '';
      expect(embeddedXml).toContain('<service>wsfe</service>');
    });

    it('debe rechazar un certificado X.509 vencido antes de llamar a WSAA', () => {
      const { certPem, keyPem } = createTestCertPair(true);
      const wsaa = new AfipWsaaService();
      expect(() =>
        wsaa.signTraToCmsBase64('<loginTicketRequest/>', certPem, keyPem),
      ).toThrow(BadRequestException);
    });

    it('debe reutilizar TA cacheado vigente y serializar solicitudes concurrentes al vencer', async () => {
      const { certPem, keyPem } = createTestCertPair();
      const mockCol = {
        findOne: jest.fn().mockResolvedValue(null),
        updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
      };
      const wsaa = new AfipWsaaService(
        { db: { collection: jest.fn().mockReturnValue(mockCol) } } as any,
        { getSettings: jest.fn().mockResolvedValue({}) } as any,
      );

      // 1. Caché vigente
      const cached = await wsaa.getAccessTicket({
        isEnabled: true,
        isProduction: false,
        cuit: '20301234563',
        puntoVenta: 1,
        cert: certPem,
        privateKey: keyPem,
        wsaaToken: 'TOKEN_CACHED',
        wsaaSign: 'SIGN_CACHED',
        wsaaExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
        defaultConcepto: 1,
        defaultCbteTipo: 6,
        updatedAt: new Date(),
      });
      expect(cached.token).toBe('TOKEN_CACHED');

      // 2. Caché vencida + 2 llamadas concurrentes -> 1 sola llamada HTTP a WSAA
      const wsaaXmlResponse = `<?xml version="1.0" encoding="utf-8"?>
        <soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
          <soapenv:Body><loginCmsResponse><loginCmsReturn>
            &lt;loginTicketResponse&gt;&lt;header&gt;&lt;expirationTime&gt;2026-11-21T08:00:00-03:00&lt;/expirationTime&gt;&lt;/header&gt;&lt;credentials&gt;&lt;token&gt;NEW_TOKEN&lt;/token&gt;&lt;sign&gt;NEW_SIGN&lt;/sign&gt;&lt;/credentials&gt;&lt;/loginTicketResponse&gt;
          </loginCmsReturn></loginCmsResponse></soapenv:Body>
        </soapenv:Envelope>`;

      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => wsaaXmlResponse,
      } as Response);

      const expiredAfip = {
        isEnabled: true,
        isProduction: false,
        cuit: '20301234563',
        puntoVenta: 1,
        cert: certPem,
        privateKey: keyPem,
        wsaaToken: 'OLD',
        wsaaSign: 'OLD',
        wsaaExpiresAt: new Date(Date.now() - 1000),
        defaultConcepto: 1,
        defaultCbteTipo: 6,
        updatedAt: new Date(),
      };

      const [t1, t2] = await Promise.all([
        wsaa.getAccessTicket(expiredAfip),
        wsaa.getAccessTicket(expiredAfip),
      ]);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith(
        AFIP_URLS.WSAA_HOMO,
        expect.objectContaining({ method: 'POST' }),
      );
      expect(t1.token).toBe('NEW_TOKEN');
      expect(t2.sign).toBe('NEW_SIGN');
      const persistedWsaa = mockCol.updateOne.mock.calls[0][1].$set;
      expect(isEncryptedSecret(persistedWsaa['afip.wsaaToken'])).toBe(true);
      expect(isEncryptedSecret(persistedWsaa['afip.wsaaSign'])).toBe(true);
      expect(decryptSecret(persistedWsaa['afip.wsaaToken'])).toBe('NEW_TOKEN');
      expect(decryptSecret(persistedWsaa['afip.wsaaSign'])).toBe('NEW_SIGN');
    });

    it('debe propagar SOAP Fault de WSAA como ServiceUnavailableException', async () => {
      const { certPem, keyPem } = createTestCertPair();
      jest.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: false,
        status: 500,
        text: async () =>
          '<soapenv:Fault><faultstring>cms.cert.untrusted: Certificado no emitido por AC de confianza</faultstring></soapenv:Fault>',
      } as Response);

      const wsaa = new AfipWsaaService();
      await expect(
        wsaa.requestLoginCms({ isProduction: false, cert: certPem, privateKey: keyPem }),
      ).rejects.toThrow(ServiceUnavailableException);
    });
  });

  describe('AfipWsfeService (FECompUltimoAutorizado y FECAESolicitar)', () => {
    it('debe consultar FECompUltimoAutorizado y solicitar CAE con XML válido', async () => {
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () =>
            '<FECompUltimoAutorizadoResponse><FECompUltimoAutorizadoResult><CbteNro>41</CbteNro></FECompUltimoAutorizadoResult></FECompUltimoAutorizadoResponse>',
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () =>
            '<FECAESolicitarResponse><FECAESolicitarResult><FeDetResp><FECAEDetResponse><Resultado>A</Resultado><CbteDesde>42</CbteDesde><CAE>76450123456789</CAE><CAEFchVto>20261130</CAEFchVto></FECAEDetResponse></FeDetResp></FECAESolicitarResult></FECAESolicitarResponse>',
        } as Response);

      const wsfe = new AfipWsfeService();
      const last = await wsfe.getLastAuthorizedVoucher({
        isProduction: false,
        token: 'TK',
        sign: 'SG',
        cuit: '20301234563',
        puntoVenta: 2,
        cbteTipo: 6,
      });
      expect(last).toBe(41);

      const cae = await wsfe.requestCae({
        isProduction: false,
        token: 'TK',
        sign: 'SG',
        cuit: '20301234563',
        puntoVenta: 2,
        cbteTipo: 6,
        concepto: 1,
        docTipo: 99,
        docNro: '0',
        cbteNumero: 42,
        condicionIvaReceptorId: 5,
        impTotal: 1210,
        impTotConc: 0,
        impNeto: 1000,
        impOpEx: 0,
        impTrib: 0,
        impIva: 210,
        ivaItems: [{ id: 5, baseImp: 1000, importe: 210 }],
      });

      expect(cae).toEqual({
        cae: '76450123456789',
        caeVto: '20261130',
        cbteNumero: 42,
        resultado: 'A',
        observations: [],
      });

      const caeRequestBody = (fetchSpy.mock.calls[1][1] as RequestInit).body as string;
      expect(caeRequestBody).toContain('<CondicionIVAReceptorId>5</CondicionIVAReceptorId>');
      expect(caeRequestBody).toContain('<ImpTotal>1210.00</ImpTotal>');
      expect(caeRequestBody).toContain('<Id>5</Id>');
    });

    it('debe lanzar BadRequestException con detalle de AFIP cuando FECAESolicitar devuelve Resultado=R', async () => {
      jest.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        text: async () =>
          '<FECAESolicitarResult><FeDetResp><FECAEDetResponse><Resultado>R</Resultado><Observaciones><Obs><Code>10016</Code><Msg>El numero o fecha del comprobante no se corresponde</Msg></Obs></Observaciones></FECAEDetResponse></FeDetResp></FECAESolicitarResult>',
      } as Response);

      const wsfe = new AfipWsfeService();
      await expect(
        wsfe.requestCae({
          isProduction: false,
          token: 'TK',
          sign: 'SG',
          cuit: '20301234563',
          puntoVenta: 1,
          cbteTipo: 11,
          concepto: 1,
          docTipo: 99,
          docNro: '0',
          cbteNumero: 1,
          impTotal: 500,
          impTotConc: 0,
          impNeto: 500,
          impOpEx: 0,
          impTrib: 0,
          impIva: 0,
          ivaItems: [],
        }),
      ).rejects.toThrow('[10016]');
    });
  });

  describe('Cálculos Fiscales, CUIT y QR RG 4291/2018', () => {
    it('debe calcular importes correctos para Factura C, Factura B sin IVA y Factura A con IVA 21%', () => {
      const factC = calculateAfipAmounts({
        totalCents: 150000,
        taxCents: 26000,
        cbteTipo: AFIP_CBTE_TIPO.FACTURA_C,
      });
      expect(factC).toEqual({
        impTotal: 1500,
        impTotConc: 0,
        impNeto: 1500,
        impOpEx: 0,
        impTrib: 0,
        impIva: 0,
        ivaItems: [],
      });

      const factB0 = calculateAfipAmounts({
        totalCents: 100000,
        taxCents: 0,
        cbteTipo: AFIP_CBTE_TIPO.FACTURA_B,
      });
      expect(factB0.impIva).toBe(0);
      expect(factB0.ivaItems).toEqual([{ id: 3, baseImp: 1000, importe: 0 }]);

      const factA21 = calculateAfipAmounts({
        totalCents: 121000,
        taxCents: 21000,
        cbteTipo: AFIP_CBTE_TIPO.FACTURA_A,
        items: [{ taxRateBasisPoints: 2100, lineSubtotalCents: 100000 }],
      });
      expect(factA21.impNeto).toBe(1000);
      expect(factA21.impIva).toBe(210);
      expect(factA21.ivaItems).toEqual([{ id: 5, baseImp: 1000, importe: 210 }]);

      expect(
        resolveCondicionIvaReceptorId({ cbteTipo: 1, docTipo: 80 }),
      ).toBe(1);
      expect(
        resolveCondicionIvaReceptorId({ cbteTipo: 6, docTipo: 99 }),
      ).toBe(5);
    });

    it('debe validar y limpiar CUIT con algoritmo Módulo 11', () => {
      expect(cleanCuit('20-30123456-3')).toBe('20301234563');
      expect(validateCuit('20-30123456-3')).toBe(true);
      expect(validateCuit('20301234569')).toBe(false);
    });

    it('debe generar URL QR de AFIP con JSON Base64 conforme a RG 4291/2018', () => {
      const fecha = new Date('2026-11-20T15:00:00Z');
      const payload = generateAfipQrPayload({
        cuit: '20-30123456-3',
        cbteTipo: AFIP_CBTE_TIPO.FACTURA_B,
        ptoVta: 2,
        cbteNro: 15,
        importeCents: 123450,
        fecha,
        docTipo: AFIP_DOC_TIPO.CONSUMIDOR_FINAL,
        docNro: '0',
        cae: '76450123456789',
      });

      const url = generateAfipQrUrl({
        cuit: '20301234563',
        cbteTipo: AFIP_CBTE_TIPO.FACTURA_B,
        ptoVta: 2,
        cbteNro: 15,
        importeCents: 123450,
        fecha,
        docTipo: AFIP_DOC_TIPO.CONSUMIDOR_FINAL,
        docNro: '0',
        cae: '76450123456789',
      });

      expect(url.startsWith(AFIP_URLS.QR_VERIFY_BASE)).toBe(true);
      const b64 = url.slice(AFIP_URLS.QR_VERIFY_BASE.length);
      const decoded = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
      expect(decoded).toEqual(payload);
    });
  });

  describe('AfipInvoiceService (Orquestación de Emisión Real)', () => {
    it('debe resolver tipo de comprobante según condición de IVA', () => {
      const svc = new AfipInvoiceService({ db: {} } as any, {} as any);
      expect(svc.resolveCbteTipo('Responsable Inscripto')).toBe(AFIP_CBTE_TIPO.FACTURA_A);
      expect(svc.resolveCbteTipo('Monotributo')).toBe(AFIP_CBTE_TIPO.FACTURA_C);
      expect(svc.resolveCbteTipo('Consumidor Final')).toBe(AFIP_CBTE_TIPO.FACTURA_B);
      expect(svc.resolveCbteTipo(null, AFIP_CBTE_TIPO.FACTURA_C)).toBe(
        AFIP_CBTE_TIPO.FACTURA_C,
      );
    });

    it('debe resolver isAfipEnabled por companyId cuando existe override de empresa', async () => {
      const companyId = new Types.ObjectId().toString();
      const mockSettings = {
        resolveIntegrationSettings: jest
          .fn()
          .mockResolvedValue({ isEnabled: true, isProduction: false }),
      };

      const svc = new AfipInvoiceService({ db: {} } as any, mockSettings as any);
      const enabled = await svc.isAfipEnabled(companyId);

      expect(mockSettings.resolveIntegrationSettings).toHaveBeenCalledWith(
        'afip',
        companyId,
      );
      expect(enabled).toBe(true);
    });

    it('debe exigir certificado y clave privada reales (sin CAE simulado)', async () => {
      const saleId = new Types.ObjectId();
      const mockCol = {
        findOne: jest.fn().mockResolvedValue({
          _id: saleId,
          totalCents: 10000,
          taxCents: 0,
        }),
      };
      const mockSettings = {
        resolveIntegrationSettings: jest.fn().mockResolvedValue({
          isEnabled: true,
          isProduction: false,
          cuit: '20301234563',
          puntoVenta: 1,
          cert: null,
          privateKey: null,
        }),
      };

      const svc = new AfipInvoiceService(
        { db: { collection: jest.fn().mockReturnValue(mockCol) } } as any,
        mockSettings as any,
      );

      await expect(
        svc.emitElectronicInvoiceForSale(saleId.toString()),
      ).rejects.toThrow('Falta cargar el certificado X.509');
    });

    it('debe ejecutar WSAA -> FECompUltimoAutorizado -> FECAESolicitar y guardar el CAE + QR reales', async () => {
      const saleId = new Types.ObjectId();
      const companyId = new Types.ObjectId().toString();
      const mockSalesCol = {
        findOne: jest.fn().mockResolvedValue({
          _id: saleId,
          totalCents: 121000,
          taxCents: 21000,
          items: [{ taxRateBasisPoints: 2100, lineSubtotalCents: 100000 }],
        }),
        updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
      };

      const mockSettings = {
        resolveIntegrationSettings: jest.fn().mockResolvedValue({
          isEnabled: true,
          isProduction: false,
          cuit: '20301234563',
          puntoVenta: 3,
          cert: 'CERT',
          privateKey: 'KEY',
          defaultConcepto: 1,
          defaultCbteTipo: 6,
        }),
      };
      const mockWsaa = {
        getAccessTicket: jest.fn().mockResolvedValue({
          token: 'WSAA_TK',
          sign: 'WSAA_SG',
          expiresAt: new Date(Date.now() + 3600_000),
        }),
      };
      const mockWsfe = {
        getLastAuthorizedVoucher: jest.fn().mockResolvedValue(99),
        requestCae: jest.fn().mockResolvedValue({
          cae: '76450999888777',
          caeVto: '20261130',
          cbteNumero: 100,
          resultado: 'A',
          observations: [],
        }),
      };

      const svc = new AfipInvoiceService(
        { db: { collection: jest.fn().mockReturnValue(mockSalesCol) } } as any,
        mockSettings as any,
        mockWsaa as any,
        mockWsfe as any,
      );

      const invoice = await svc.emitElectronicInvoiceForSale(saleId.toString(), {
        companyId,
        docNro: '30111222',
      });

      expect(mockWsaa.getAccessTicket).toHaveBeenCalled();
      expect(mockWsfe.getLastAuthorizedVoucher).toHaveBeenCalledWith(
        expect.objectContaining({
          cuit: '20301234563',
          puntoVenta: 3,
          cbteTipo: 6,
        }),
      );
      expect(mockWsfe.requestCae).toHaveBeenCalledWith(
        expect.objectContaining({
          cbteNumero: 100,
          docTipo: AFIP_DOC_TIPO.DNI,
          docNro: '30111222',
          impTotal: 1210,
          impNeto: 1000,
          impIva: 210,
        }),
      );
      expect(invoice).toMatchObject({
        cae: '76450999888777',
        caeVto: '20261130',
        cbteTipo: 6,
        puntoVenta: 3,
        cbteNumero: 100,
        docTipo: AFIP_DOC_TIPO.DNI,
        docNro: '30111222',
      });
      expect(invoice?.qrData).toContain(AFIP_URLS.QR_VERIFY_BASE);
      expect(mockSalesCol.updateOne).toHaveBeenCalledWith(
        { _id: saleId },
        expect.objectContaining({
          $set: expect.objectContaining({ afipInvoice: invoice }),
        }),
      );
    });

    it('debe ser idempotente y devolver el comprobante existente sin llamar a AFIP', async () => {
      const saleId = new Types.ObjectId();
      const existing = { cae: '76450000000001', cbteNumero: 5 };
      const mockSalesCol = {
        findOne: jest.fn().mockResolvedValue({ _id: saleId, afipInvoice: existing }),
      };
      const mockWsaa = { getAccessTicket: jest.fn() };
      const svc = new AfipInvoiceService(
        { db: { collection: jest.fn().mockReturnValue(mockSalesCol) } } as any,
        {
          resolveIntegrationSettings: jest.fn().mockResolvedValue({ isEnabled: true }),
        } as any,
        mockWsaa as any,
      );

      const res = await svc.emitElectronicInvoiceForSale(saleId.toString());
      expect(res).toBe(existing);
      expect(mockWsaa.getAccessTicket).not.toHaveBeenCalled();
    });

    it('debe emitir Nota de Crédito electrónica (CbteTipo 3/8/13) con CbtesAsoc al anular factura previa', async () => {
      expect(resolveCreditNoteCbteTipo(AFIP_CBTE_TIPO.FACTURA_A)).toBe(AFIP_CBTE_TIPO.NOTA_CREDITO_A);
      expect(resolveCreditNoteCbteTipo(AFIP_CBTE_TIPO.FACTURA_B)).toBe(AFIP_CBTE_TIPO.NOTA_CREDITO_B);
      expect(resolveCreditNoteCbteTipo(AFIP_CBTE_TIPO.FACTURA_C)).toBe(AFIP_CBTE_TIPO.NOTA_CREDITO_C);

      const xmlWithAsoc = buildRequestCaeBodyXml({
        isProduction: false,
        token: 'TK',
        sign: 'SG',
        cuit: '20301234563',
        puntoVenta: 3,
        cbteTipo: AFIP_CBTE_TIPO.NOTA_CREDITO_B,
        concepto: 1,
        docTipo: 99,
        docNro: '0',
        cbteNumero: 12,
        cbtesAsoc: [{ tipo: 6, ptoVta: 3, nro: 100, cuit: '20301234563' }],
        impTotal: 1210,
        impTotConc: 0,
        impNeto: 1000,
        impOpEx: 0,
        impTrib: 0,
        impIva: 210,
        ivaItems: [{ id: 5, baseImp: 1000, importe: 210 }],
      });
      expect(xmlWithAsoc).toContain('<CbtesAsoc>');
      expect(xmlWithAsoc).toContain('<Tipo>6</Tipo>');
      expect(xmlWithAsoc).toContain('<Nro>100</Nro>');

      const saleId = new Types.ObjectId();
      const mockSalesCol = {
        findOne: jest.fn().mockResolvedValue({
          _id: saleId,
          totalCents: 121000,
          taxCents: 21000,
          items: [{ taxRateBasisPoints: 2100, lineSubtotalCents: 100000 }],
          afipInvoice: {
            cae: '76450999888777',
            caeVto: '20261130',
            cbteTipo: AFIP_CBTE_TIPO.FACTURA_B,
            puntoVenta: 3,
            cbteNumero: 100,
            docTipo: AFIP_DOC_TIPO.CONSUMIDOR_FINAL,
            docNro: '0',
          },
          afipCreditNote: null,
        }),
        updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
      };

      const mockWsaa = {
        getAccessTicket: jest.fn().mockResolvedValue({
          token: 'WSAA_TK',
          sign: 'WSAA_SG',
          expiresAt: new Date(Date.now() + 3600_000),
        }),
      };
      const mockWsfe = {
        getLastAuthorizedVoucher: jest.fn().mockResolvedValue(11),
        requestCae: jest.fn().mockResolvedValue({
          cae: '76450111222333',
          caeVto: '20261205',
          cbteNumero: 12,
          resultado: 'A',
          observations: [],
        }),
      };

      const svc = new AfipInvoiceService(
        { db: { collection: jest.fn().mockReturnValue(mockSalesCol) } } as any,
        {
          resolveIntegrationSettings: jest.fn().mockResolvedValue({
            isEnabled: true,
            isProduction: false,
            cuit: '20301234563',
            puntoVenta: 3,
            cert: 'CERT',
            privateKey: 'KEY',
            defaultConcepto: 1,
            defaultCbteTipo: 6,
          }),
        } as any,
        mockWsaa as any,
        mockWsfe as any,
      );

      const nc = await svc.emitCreditNoteForSale(saleId.toString());
      expect(mockWsfe.requestCae).toHaveBeenCalledWith(
        expect.objectContaining({
          cbteTipo: AFIP_CBTE_TIPO.NOTA_CREDITO_B,
          cbteNumero: 12,
          cbtesAsoc: [{ tipo: 6, ptoVta: 3, nro: 100, cuit: '20301234563' }],
        }),
      );
      expect(nc?.cbteTipo).toBe(AFIP_CBTE_TIPO.NOTA_CREDITO_B);
      expect(nc?.cae).toBe('76450111222333');
      expect(mockSalesCol.updateOne).toHaveBeenCalledWith(
        { _id: saleId },
        expect.objectContaining({
          $set: expect.objectContaining({ afipCreditNote: nc }),
        }),
      );
    });

    it('debe rechazar Factura A sin CUIT receptor válido antes de llamar a AFIP', async () => {
      const saleId = new Types.ObjectId();
      const mockSalesCol = {
        findOne: jest.fn().mockResolvedValue({
          _id: saleId,
          totalCents: 121000,
          taxCents: 21000,
          items: [],
        }),
      };
      const mockWsaa = { getAccessTicket: jest.fn() };
      const svc = new AfipInvoiceService(
        { db: { collection: jest.fn().mockReturnValue(mockSalesCol) } } as any,
        {
          resolveIntegrationSettings: jest.fn().mockResolvedValue({
            isEnabled: true,
            isProduction: false,
            cuit: '20301234563',
            puntoVenta: 1,
            cert: 'CERT',
            privateKey: 'KEY',
          }),
        } as any,
        mockWsaa as any,
      );

      await expect(
        svc.emitElectronicInvoiceForSale(saleId.toString(), {
          cbteTipoOverride: AFIP_CBTE_TIPO.FACTURA_A,
          docTipo: AFIP_DOC_TIPO.CONSUMIDOR_FINAL,
          docNro: '0',
        }),
      ).rejects.toThrow(BadRequestException);
      expect(mockWsaa.getAccessTicket).not.toHaveBeenCalled();
    });
  });
});
