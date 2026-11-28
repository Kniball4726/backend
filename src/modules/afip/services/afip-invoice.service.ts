import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import {
  getConnectedDb,
  parseObjectIdOrThrow,
} from '../../../common/helpers/mongo.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { AfipSettings, SettingsService } from '../../master/services/settings.service';
import { SaleAfipInvoice } from '../../sales/schemas/sale.schema';
import { AFIP_CBTE_TIPO } from '../afip.constants';
import {
  assertValidRecipientForVoucher,
  buildRequestCaeParams,
  buildSaleAfipInvoice,
  resolveCbteTipo as resolveCbteTipoDomain,
  resolveCreditNoteCbteTipo,
  resolveRecipientDocument,
  validateAfipEmissionConfig,
} from '../domain/afip-voucher.resolver';
import { KeyedAsyncQueue } from '../helpers/keyed-sequence-queue';
import { AfipWsaaService } from './afip-wsaa.service';
import { AfipWsfeService } from './afip-wsfe.service';

export interface EmitInvoiceOptions {
  docTipo?: number; // 80: CUIT, 96: DNI, 99: Consumidor Final
  docNro?: string;
  cbteTipoOverride?: number;
  condicionIva?: string | null;
  companyId?: string | null;
}

@Injectable()
export class AfipInvoiceService {
  private readonly logger = new Logger(AfipInvoiceService.name);
  private readonly wsaaService: AfipWsaaService;
  private readonly wsfeService: AfipWsfeService;
  private readonly sequenceQueue = new KeyedAsyncQueue();

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly settingsService: SettingsService,
    @Optional() wsaaService?: AfipWsaaService,
    @Optional() wsfeService?: AfipWsfeService,
  ) {
    this.wsaaService = wsaaService ?? new AfipWsaaService(connection, settingsService);
    this.wsfeService = wsfeService ?? new AfipWsfeService();
  }

  private async resolveAfipSettings(
    companyId?: string | null,
  ): Promise<AfipSettings | null> {
    if (typeof this.settingsService.resolveIntegrationSettings === 'function') {
      return this.settingsService.resolveIntegrationSettings('afip', companyId);
    }
    const settings = await this.settingsService.getSettings();
    return settings.afip ?? null;
  }

  /**
   * Determina si la facturación electrónica AFIP se encuentra habilitada para la empresa o globalmente por MASTER.
   */
  async isAfipEnabled(companyId?: string | null): Promise<boolean> {
    const afip = await this.resolveAfipSettings(companyId);
    return Boolean(afip?.isEnabled);
  }

  /**
   * Resuelve el tipo de comprobante AFIP (1: Factura A, 6: Factura B, 11: Factura C)
   * según la condición de IVA del cliente o configuración por defecto.
   */
  public resolveCbteTipo(
    condicionIva?: string | null,
    defaultCbteTipo: number = AFIP_CBTE_TIPO.FACTURA_B,
  ): number {
    return resolveCbteTipoDomain(condicionIva, defaultCbteTipo);
  }

  /**
   * Emite y vincula una factura electrónica real en AFIP/ARCA (WSAA + WSFEv1 FECAESolicitar)
   * a una venta completada. Es idempotente: si la venta ya tiene `afipInvoice`, la devuelve.
   */
  async emitElectronicInvoiceForSale(
    saleId: string,
    options?: EmitInvoiceOptions,
  ): Promise<SaleAfipInvoice | null> {
    const afip = await this.resolveAfipSettings(options?.companyId);
    if (!afip || !afip.isEnabled) {
      this.logger.debug(
        `Venta ${saleId} omitida de emisión fiscal AFIP (Facturación Electrónica desactivada).`,
      );
      return null;
    }

    const saleObjectId = parseObjectIdOrThrow(saleId, 'ID de venta inválido');
    const salesCol = getConnectedDb(this.connection).collection(COLLECTION_NAMES.SALES);
    const sale = await salesCol.findOne({ _id: saleObjectId });
    if (!sale) {
      throw new BadRequestException('Venta no encontrada para emitir factura fiscal');
    }
    if (sale.afipInvoice) {
      return sale.afipInvoice as SaleAfipInvoice;
    }

    const config = validateAfipEmissionConfig(afip);
    const cbteTipo =
      options?.cbteTipoOverride ??
      this.resolveCbteTipo(options?.condicionIva, config.defaultCbteTipo);
    const { docTipo, docNro } = resolveRecipientDocument(options);
    assertValidRecipientForVoucher({ cbteTipo, docTipo, docNro });
    const queueKey = `${config.cuitEmpresa}:${config.ptoVta}:${cbteTipo}:${config.isProduction ? 'prod' : 'homo'}`;

    return this.sequenceQueue.enqueue(queueKey, async () => {
      const freshSale = await salesCol.findOne({ _id: saleObjectId });
      if (freshSale?.afipInvoice) {
        return freshSale.afipInvoice as SaleAfipInvoice;
      }

      const ticket = await this.wsaaService.getAccessTicket(afip, options?.companyId);
      const lastAuthorized = await this.wsfeService.getLastAuthorizedVoucher({
        isProduction: config.isProduction,
        token: ticket.token,
        sign: ticket.sign,
        cuit: config.cuitEmpresa,
        puntoVenta: config.ptoVta,
        cbteTipo,
      });

      const now = new Date();
      const caeResult = await this.wsfeService.requestCae(
        buildRequestCaeParams({
          config,
          ticket,
          sale,
          cbteTipo,
          docTipo,
          docNro,
          cbteNumero: lastAuthorized + 1,
          condicionIva: options?.condicionIva,
          now,
        }),
      );

      const afipInvoice = buildSaleAfipInvoice({
        cuitEmpresa: config.cuitEmpresa,
        cbteTipo,
        ptoVta: config.ptoVta,
        docTipo,
        docNro,
        totalCents: Number(sale.totalCents) || 0,
        caeResult,
        emittedAt: now,
      });

      await salesCol.updateOne(
        { _id: saleObjectId },
        { $set: { afipInvoice, updatedAt: now } },
      );

      this.logger.log(
        `Factura Electrónica AFIP autorizada (${config.isProduction ? 'PROD' : 'HOMO'}): Cbte ${cbteTipo}-${config.ptoVta}-${caeResult.cbteNumero} | CAE: ${caeResult.cae}`,
      );
      return afipInvoice;
    });
  }

  /**
   * Emite una Nota de Crédito electrónica AFIP (CbteTipo 3/8/13 con `CbtesAsoc`)
   * para anular fiscalmente una venta que ya poseía `afipInvoice` autorizada.
   * Es idempotente: si ya tiene `afipCreditNote`, la devuelve.
   */
  async emitCreditNoteForSale(
    saleId: string,
    options?: { companyId?: string | null },
  ): Promise<SaleAfipInvoice | null> {
    const afip = await this.resolveAfipSettings(options?.companyId);
    if (!afip || !afip.isEnabled) {
      return null;
    }

    const saleObjectId = parseObjectIdOrThrow(saleId, 'ID de venta inválido');
    const salesCol = getConnectedDb(this.connection).collection(
      COLLECTION_NAMES.SALES,
    );
    const sale = await salesCol.findOne({ _id: saleObjectId });
    if (!sale || !sale.afipInvoice) {
      return null;
    }
    if (sale.afipCreditNote) {
      return sale.afipCreditNote as SaleAfipInvoice;
    }

    const originalInvoice = sale.afipInvoice as SaleAfipInvoice;
    const config = validateAfipEmissionConfig(afip);
    const ncCbteTipo = resolveCreditNoteCbteTipo(originalInvoice.cbteTipo);
    const ptoVta = originalInvoice.puntoVenta ?? config.ptoVta;
    const queueKey = `${config.cuitEmpresa}:${ptoVta}:${ncCbteTipo}:${config.isProduction ? 'prod' : 'homo'}`;

    return this.sequenceQueue.enqueue(queueKey, async () => {
      const freshSale = await salesCol.findOne({ _id: saleObjectId });
      if (freshSale?.afipCreditNote) {
        return freshSale.afipCreditNote as SaleAfipInvoice;
      }

      const ticket = await this.wsaaService.getAccessTicket(
        afip,
        options?.companyId,
      );
      const lastAuthorized = await this.wsfeService.getLastAuthorizedVoucher({
        isProduction: config.isProduction,
        token: ticket.token,
        sign: ticket.sign,
        cuit: config.cuitEmpresa,
        puntoVenta: ptoVta,
        cbteTipo: ncCbteTipo,
      });

      const now = new Date();
      const caeResult = await this.wsfeService.requestCae(
        buildRequestCaeParams({
          config: { ...config, ptoVta },
          ticket,
          sale,
          cbteTipo: ncCbteTipo,
          docTipo: originalInvoice.docTipo,
          docNro: originalInvoice.docNro,
          cbteNumero: lastAuthorized + 1,
          cbtesAsoc: [
            {
              tipo: originalInvoice.cbteTipo,
              ptoVta: originalInvoice.puntoVenta,
              nro: originalInvoice.cbteNumero,
              cuit: config.cuitEmpresa,
            },
          ],
          now,
        }),
      );

      const afipCreditNote = buildSaleAfipInvoice({
        cuitEmpresa: config.cuitEmpresa,
        cbteTipo: ncCbteTipo,
        ptoVta,
        docTipo: originalInvoice.docTipo,
        docNro: originalInvoice.docNro,
        totalCents: Number(sale.totalCents) || 0,
        caeResult,
        emittedAt: now,
      });

      await salesCol.updateOne(
        { _id: saleObjectId },
        { $set: { afipCreditNote, updatedAt: now } },
      );

      this.logger.log(
        `Nota de Crédito AFIP autorizada (${config.isProduction ? 'PROD' : 'HOMO'}): Cbte ${ncCbteTipo}-${ptoVta}-${caeResult.cbteNumero} (Asoc. ${originalInvoice.cbteTipo}-${originalInvoice.puntoVenta}-${originalInvoice.cbteNumero}) | CAE: ${caeResult.cae}`,
      );
      return afipCreditNote;
    });
  }
}
