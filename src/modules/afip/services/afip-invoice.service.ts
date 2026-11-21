import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { AfipSettings, SettingsService } from '../../master/services/settings.service';
import { SaleAfipInvoice } from '../../sales/schemas/sale.schema';
import { AFIP_CBTE_TIPO, AFIP_DOC_TIPO } from '../afip.constants';
import {
  calculateAfipAmounts,
  resolveCondicionIvaReceptorId,
} from '../domain/afip-amounts.calculator';
import { cleanCuit, validateCuit } from '../domain/afip-cuit.validator';
import { generateAfipQrUrl } from '../domain/afip-qr.generator';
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
  private readonly voucherQueues = new Map<string, Promise<unknown>>();

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly settingsService: SettingsService,
    @Optional() wsaaService?: AfipWsaaService,
    @Optional() wsfeService?: AfipWsfeService,
  ) {
    this.wsaaService = wsaaService ?? new AfipWsaaService(connection, settingsService);
    this.wsfeService = wsfeService ?? new AfipWsfeService();
  }

  private get db() {
    if (!this.connection.db) {
      throw new ServiceUnavailableException('Base de datos no conectada');
    }
    return this.connection.db;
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
   * Serializa solicitudes de numeración y CAE por (cuit, ptoVta, cbteTipo) para evitar
   * colisiones secuenciales si dos ventas se cobran en el mismo segundo.
   */
  private enqueueBySequence<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.voucherQueues.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tracked = run.finally(() => {
      if (this.voucherQueues.get(key) === tracked) {
        this.voucherQueues.delete(key);
      }
    });
    this.voucherQueues.set(key, tracked);
    return run;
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

    if (!Types.ObjectId.isValid(saleId)) {
      throw new BadRequestException('ID de venta inválido');
    }

    const sale = await this.db.collection(COLLECTION_NAMES.SALES).findOne({
      _id: new Types.ObjectId(saleId),
    });

    if (!sale) {
      throw new BadRequestException('Venta no encontrada para emitir factura fiscal');
    }

    // Idempotencia: si ya tiene CAE asignado, devuelve la factura existente
    if (sale.afipInvoice) {
      return sale.afipInvoice as SaleAfipInvoice;
    }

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

    const ptoVta = afip.puntoVenta ?? 1;
    const cbteTipo =
      options?.cbteTipoOverride ??
      this.resolveCbteTipo(
        options?.condicionIva,
        afip.defaultCbteTipo ?? AFIP_CBTE_TIPO.FACTURA_B,
      );

    const rawDocNro = cleanCuit(options?.docNro) || '0';
    let docTipo = options?.docTipo ?? AFIP_DOC_TIPO.CONSUMIDOR_FINAL;
    let docNro = rawDocNro;

    if (!options?.docTipo && rawDocNro !== '0') {
      docTipo =
        rawDocNro.length === 11
          ? AFIP_DOC_TIPO.CUIT
          : AFIP_DOC_TIPO.DNI;
    }
    if (docTipo === AFIP_DOC_TIPO.CONSUMIDOR_FINAL) {
      docNro = '0';
    }

    const queueKey = `${cuitEmpresa}:${ptoVta}:${cbteTipo}:${afip.isProduction ? 'prod' : 'homo'}`;

    return this.enqueueBySequence(queueKey, async () => {
      // Re-verificar idempotencia dentro de la cola por si otra llamada ya emitió el CAE
      const freshSale = await this.db
        .collection(COLLECTION_NAMES.SALES)
        .findOne({ _id: new Types.ObjectId(saleId) });
      if (freshSale?.afipInvoice) {
        return freshSale.afipInvoice as SaleAfipInvoice;
      }

      const ticket = await this.wsaaService.getAccessTicket(afip, options?.companyId);
      const isProduction = Boolean(afip.isProduction);

      const lastAuthorized = await this.wsfeService.getLastAuthorizedVoucher({
        isProduction,
        token: ticket.token,
        sign: ticket.sign,
        cuit: cuitEmpresa,
        puntoVenta: ptoVta,
        cbteTipo,
      });

      const nextCbteNro = lastAuthorized + 1;
      const now = new Date();
      const amounts = calculateAfipAmounts({
        totalCents: Number(sale.totalCents) || 0,
        taxCents: Number(sale.taxCents) || 0,
        cbteTipo,
        items: Array.isArray(sale.items) ? sale.items : [],
      });

      const condicionIvaReceptorId = resolveCondicionIvaReceptorId({
        cbteTipo,
        docTipo,
        condicionIva: options?.condicionIva,
      });

      const caeResult = await this.wsfeService.requestCae({
        isProduction,
        token: ticket.token,
        sign: ticket.sign,
        cuit: cuitEmpresa,
        puntoVenta: ptoVta,
        cbteTipo,
        concepto: afip.defaultConcepto ?? 1,
        docTipo,
        docNro,
        cbteNumero: nextCbteNro,
        cbteFecha: now,
        condicionIvaReceptorId,
        ...amounts,
      });

      const qrUrl = generateAfipQrUrl({
        cuit: cuitEmpresa,
        cbteTipo,
        ptoVta,
        cbteNro: caeResult.cbteNumero,
        importeCents: Number(sale.totalCents) || 0,
        fecha: now,
        docTipo,
        docNro,
        cae: caeResult.cae,
      });

      const afipInvoice: SaleAfipInvoice = {
        cae: caeResult.cae,
        caeVto: caeResult.caeVto,
        cbteTipo,
        puntoVenta: ptoVta,
        cbteNumero: caeResult.cbteNumero,
        docTipo,
        docNro,
        qrData: qrUrl,
        emitidoAt: now,
      };

      await this.db.collection(COLLECTION_NAMES.SALES).updateOne(
        { _id: new Types.ObjectId(saleId) },
        {
          $set: {
            afipInvoice,
            updatedAt: now,
          },
        },
      );

      this.logger.log(
        `Factura Electrónica AFIP autorizada (${isProduction ? 'PROD' : 'HOMO'}): Cbte ${cbteTipo}-${ptoVta}-${caeResult.cbteNumero} | CAE: ${caeResult.cae}`,
      );

      return afipInvoice;
    });
  }
}
