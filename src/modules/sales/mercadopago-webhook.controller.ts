import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Optional,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { createHmac } from 'crypto';
import { safeCompareStrings } from '../../common/helpers/crypto.helper';
import { SettingsService } from '../master/services/settings.service';
import { MercadoPagoPosService } from './services/mercadopago-pos.service';

export function verifyMercadoPagoWebhookSignature(params: {
  xSignature?: string;
  xRequestId?: string;
  dataId?: string;
  webhookSecret: string;
}): boolean {
  const { xSignature, xRequestId, dataId, webhookSecret } = params;
  if (!xSignature || !webhookSecret) return false;

  const parts = new Map<string, string>();
  for (const seg of xSignature.split(',')) {
    const [k, v] = seg.split('=');
    if (k && v) parts.set(k.trim(), v.trim());
  }

  const ts = parts.get('ts');
  const v1 = parts.get('v1');
  if (!ts || !v1) return false;

  const manifestSegments: string[] = [];
  if (dataId) manifestSegments.push(`id:${dataId.toLowerCase()};`);
  if (xRequestId) manifestSegments.push(`request-id:${xRequestId};`);
  manifestSegments.push(`ts:${ts};`);
  const manifest = manifestSegments.join('');

  const expected = createHmac('sha256', webhookSecret)
    .update(manifest)
    .digest('hex');

  return safeCompareStrings(expected, v1);
}

@ApiTags('Mercado Pago (Webhooks Públicos)')
@Controller('sales/mercadopago')
export class MercadoPagoWebhookController {
  private readonly logger = new Logger(MercadoPagoWebhookController.name);

  constructor(
    @Optional() private readonly settingsService?: SettingsService,
    @Optional() private readonly mpPosService?: MercadoPagoPosService,
  ) {}

  @Post('webhook')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Webhook IPN público para recibir y verificar notificaciones HMAC-SHA256 en tiempo real desde Mercado Pago',
  })
  async handleWebhook(
    @Body() body: any,
    @Query() query: any,
    @Headers('x-signature') xSignature?: string,
    @Headers('x-request-id') xRequestId?: string,
  ) {
    const eventType = String(body?.type || query?.topic || 'desconocido');
    const dataId = String(
      body?.data?.id || query?.['data.id'] || query?.id || '',
    ).trim();
    const companyId =
      typeof query?.companyId === 'string' ? query.companyId.trim() : null;

    let signatureVerified = false;
    if (this.settingsService) {
      const mpSettings =
        typeof this.settingsService.resolveIntegrationSettings === 'function'
          ? await this.settingsService.resolveIntegrationSettings(
              'mercadoPago',
              companyId,
            )
          : (await this.settingsService.getSettings())?.mercadoPago ?? null;

      if (mpSettings?.webhookSecret) {
        signatureVerified = verifyMercadoPagoWebhookSignature({
          xSignature,
          xRequestId,
          dataId: dataId || undefined,
          webhookSecret: mpSettings.webhookSecret,
        });
        if (!signatureVerified) {
          this.logger.warn(
            `Webhook Mercado Pago rechazado por firma x-signature inválida (data.id=${dataId || 's/d'}).`,
          );
          throw new UnauthorizedException(
            'Firma x-signature de Mercado Pago inválida o ausente.',
          );
        }
      } else if (process.env.NODE_ENV === 'production') {
        this.logger.warn(
          `Webhook Mercado Pago rechazado en producción: falta webhookSecret configurado (companyId=${companyId || 'GLOBAL'}).`,
        );
        throw new UnauthorizedException(
          'Webhook Mercado Pago no autorizado: falta webhookSecret configurado.',
        );
      }
    }

    this.logger.log(
      `Mercado Pago Webhook recibido. Tipo: ${eventType}. ID: ${dataId || 's/d'}. Firma verificada: ${signatureVerified}`,
    );

    if (
      dataId &&
      this.mpPosService &&
      (eventType === 'payment' || eventType === 'payment.updated' || eventType === 'payment.created')
    ) {
      void this.mpPosService.processWebhookPayment(dataId, companyId);
    }

    return {
      received: true,
      verified: signatureVerified,
      timestamp: new Date().toISOString(),
    };
  }
}
