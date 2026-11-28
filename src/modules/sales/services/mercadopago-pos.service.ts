import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { generateQrDataUri } from '../../../common/helpers/qr-svg.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { MercadoPagoSettings, SettingsService } from '../../master/services/settings.service';

export interface CreateQrOrderParams {
  totalPesos: number;
  title?: string;
  externalReference: string;
  cashierBranch?: string;
  cashierName?: string;
  companyId?: string | null;
}

export interface QrOrderResult {
  isAvailable: boolean;
  message?: string;
  externalReference: string;
  qrData?: string;
  qrImageUrl?: string;
  initPoint?: string;
  status: 'pending' | 'approved' | 'rejected' | 'disabled';
}

export interface ApprovedWebhookPayment {
  paymentId: string;
  externalReference: string;
  status: string;
  paymentMethodId?: string;
  amount?: number;
  dateApproved?: string;
  recordedAt: number;
}

@Injectable()
export class MercadoPagoPosService {
  private readonly logger = new Logger(MercadoPagoPosService.name);
  private readonly confirmedPayments = new Map<string, ApprovedWebhookPayment>();

  constructor(
    private readonly settingsService: SettingsService,
    @Optional() @InjectConnection() private readonly connection?: Connection,
  ) {}

  private async resolveBrandDescriptor(companyId?: string | null): Promise<{
    brandName: string;
    statementDescriptor: string;
  }> {
    let brandName = 'JustiMobile';
    if (this.connection?.db) {
      try {
        if (companyId && Types.ObjectId.isValid(companyId)) {
          const company = await this.connection.db
            .collection(COLLECTION_NAMES.COMPANIES)
            .findOne(
              { _id: new Types.ObjectId(companyId) },
              { projection: { name: 1, legalName: 1 } },
            );
          if (company?.name) brandName = String(company.name);
        } else if (typeof this.settingsService.getSettings === 'function') {
          const settings = await this.settingsService.getSettings();
          if (settings?.businessName) brandName = settings.businessName;
        }
      } catch {
        // Fallback silencioso a marca default
      }
    }
    const statementDescriptor =
      brandName
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^A-Za-z0-9 ]/g, '')
        .trim()
        .toUpperCase()
        .slice(0, 13) || 'JUSTIMOBILE';

    return { brandName, statementDescriptor };
  }

  private pruneConfirmedPayments(): void {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [ref, rec] of this.confirmedPayments.entries()) {
      if (rec.recordedAt < cutoff) this.confirmedPayments.delete(ref);
    }
  }

  /**
   * Procesa una notificación Webhook verificada consultando el pago real en Mercado Pago
   * y almacenándolo en caché local para confirmación instantánea del POS.
   */
  async processWebhookPayment(
    paymentId: string,
    companyId?: string | null,
  ): Promise<ApprovedWebhookPayment | null> {
    const mp = await this.resolveMpSettings(companyId);
    if (!mp?.accessToken) return null;

    try {
      const res = await this.fetchWithTimeout(
        `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
        {
          headers: { Authorization: `Bearer ${mp.accessToken.trim()}` },
        },
        10_000,
      );
      if (!res.ok) return null;
      const payment = await res.json().catch(() => null);
      if (!payment || !payment.external_reference) return null;

      this.pruneConfirmedPayments();
      const record: ApprovedWebhookPayment = {
        paymentId: String(payment.id),
        externalReference: String(payment.external_reference),
        status: String(payment.status || 'pending'),
        paymentMethodId: payment.payment_method_id,
        amount: payment.transaction_amount,
        dateApproved: payment.date_approved,
        recordedAt: Date.now(),
      };

      if (record.status === 'approved') {
        this.confirmedPayments.set(record.externalReference, record);
      }
      return record;
    } catch (err) {
      this.logger.warn(
        `Error consultando pago Webhook MP (${paymentId}): ${
          err instanceof Error ? err.message : err
        }`,
      );
      return null;
    }
  }

  private async resolveMpSettings(
    companyId?: string | null,
  ): Promise<MercadoPagoSettings | null> {
    if (typeof this.settingsService.resolveIntegrationSettings === 'function') {
      return this.settingsService.resolveIntegrationSettings('mercadoPago', companyId);
    }
    const settings = await this.settingsService.getSettings();
    return settings.mercadoPago ?? null;
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = 12_000,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async createQrOrder(params: CreateQrOrderParams): Promise<QrOrderResult> {
    const mp = await this.resolveMpSettings(params.companyId);

    if (!mp || !mp.isEnabled || !mp.accessToken) {
      return {
        isAvailable: false,
        status: 'disabled',
        externalReference: params.externalReference,
        message:
          'El cobro con QR Mercado Pago se encuentra deshabilitado o sin credenciales configuradas por el usuario MASTER.',
      };
    }

    const isSandbox = Boolean(mp.isSandbox);
    const token = mp.accessToken.trim();
    const notificationUrl =
      process.env.MERCADOPAGO_WEBHOOK_URL ||
      'https://justimobileapi.onrender.com/api/v1/sales/mercadopago/webhook';

    const { brandName, statementDescriptor } = await this.resolveBrandDescriptor(
      params.companyId,
    );

    try {
      const preferencePayload = {
        items: [
          {
            title: params.title || `Compra ${brandName}`,
            quantity: 1,
            currency_id: 'ARS',
            unit_price: Number(params.totalPesos.toFixed(2)),
          },
        ],
        external_reference: params.externalReference,
        statement_descriptor: statementDescriptor,
        notification_url: notificationUrl,
        metadata: {
          branch: params.cashierBranch || 'LOCALES',
          cashier: params.cashierName || 'Operador POS',
          companyId: params.companyId || null,
        },
      };

      const res = await this.fetchWithTimeout(
        'https://api.mercadopago.com/checkout/preferences',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'User-Agent': 'JustiMobile-POS-Client/1.0',
          },
          body: JSON.stringify(preferencePayload),
        },
      );

      const data = await res.json().catch(() => null);

      if (!res.ok || !data) {
        const errorMsg =
          data?.message || data?.error || `Error HTTP ${res.status}`;
        this.logger.error(`Error al generar Preference de Mercado Pago: ${errorMsg}`);
        throw new BadRequestException(
          `No se pudo generar la orden de Mercado Pago: ${errorMsg}`,
        );
      }

      const targetUrl =
        isSandbox && data.sandbox_init_point
          ? data.sandbox_init_point
          : data.init_point;

      // QR generado 100% localmente en SVG Data URI (sin depender de api.qrserver.com)
      const qrImageUrl = generateQrDataUri(targetUrl);

      return {
        isAvailable: true,
        status: 'pending',
        externalReference: params.externalReference,
        initPoint: targetUrl,
        qrData: targetUrl,
        qrImageUrl,
      };
    } catch (err: unknown) {
      if (err instanceof BadRequestException) throw err;
      const msg = err instanceof Error ? err.message : 'Error desconocido';
      this.logger.error(`Fallo en MercadoPagoPosService.createQrOrder: ${msg}`);
      throw new ServiceUnavailableException(
        `Error de comunicación con la pasarela Mercado Pago: ${msg}`,
      );
    }
  }

  async checkPaymentStatus(
    externalReference: string,
    companyId?: string | null,
  ) {
    // 1. Si ya llegó confirmación verificada vía Webhook IPN, responder al instante
    const cached = this.confirmedPayments.get(externalReference);
    if (cached && cached.status === 'approved') {
      return {
        isPaid: true,
        status: 'approved',
        paymentId: cached.paymentId,
        paymentMethodId: cached.paymentMethodId,
        amount: cached.amount,
        dateApproved: cached.dateApproved,
      };
    }

    const mp = await this.resolveMpSettings(companyId);

    if (!mp || !mp.accessToken) {
      return {
        isPaid: false,
        status: 'disabled',
        message: 'Mercado Pago no configurado',
      };
    }

    const token = mp.accessToken.trim();

    try {
      const url = `https://api.mercadopago.com/v1/payments/search?external_reference=${encodeURIComponent(
        externalReference,
      )}&sort=date_created&criteria=desc`;

      const res = await this.fetchWithTimeout(
        url,
        {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
        10_000,
      );

      const data = await res.json().catch(() => null);

      if (!res.ok) {
        this.logger.warn(
          `Consulta de pago Mercado Pago devolvió HTTP ${res.status} para ${externalReference}`,
        );
        return {
          isPaid: false,
          status: 'pending',
        };
      }

      if (!data || !Array.isArray(data.results)) {
        return {
          isPaid: false,
          status: 'pending',
        };
      }

      const approvedPayment = data.results.find(
        (p: any) => p.status === 'approved',
      );

      if (approvedPayment) {
        return {
          isPaid: true,
          status: 'approved',
          paymentId: String(approvedPayment.id),
          paymentMethodId: approvedPayment.payment_method_id,
          amount: approvedPayment.transaction_amount,
          dateApproved: approvedPayment.date_approved,
        };
      }

      const lastPayment = data.results[0];
      return {
        isPaid: false,
        status: lastPayment ? lastPayment.status : 'pending',
      };
    } catch (err: unknown) {
      this.logger.warn(
        `No se pudo verificar estado de pago Mercado Pago (${externalReference}): ${
          err instanceof Error ? err.message : err
        }`,
      );
      return {
        isPaid: false,
        status: 'pending',
      };
    }
  }
}
