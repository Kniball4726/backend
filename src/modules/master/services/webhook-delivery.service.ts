import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { createHmac } from 'crypto';
import { Connection, Types } from 'mongoose';
import {
  assertSafeWebhookUrl,
  decryptSecret,
} from '../../../common/helpers/crypto.helper';
import { parseCompanyObjectId } from '../../../common/helpers/tenant.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';

type WebhookEvent =
  | 'sale.completed'
  | 'sale.cancelled'
  | 'customer.discount_assigned';

@Injectable()
export class WebhookDeliveryService {
  private readonly logger = new Logger(WebhookDeliveryService.name);

  constructor(
    @InjectConnection() private readonly connection: Connection,
  ) {}

  async sendSignedWebhook(
    hook: Record<string, unknown>,
    event: string,
    data: Record<string, unknown>,
    maxAttempts = 2,
  ): Promise<{
    delivered: boolean;
    statusCode: number | null;
    latencyMs: number;
    error: string | null;
  }> {
    const startMs = Date.now();
    try {
      assertSafeWebhookUrl(String(hook.targetUrl || ''));
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'URL de webhook insegura';
      this.logger.warn(
        `Webhook omitido por URL insegura (anti-SSRF): ${String(hook.name)}`,
      );
      return {
        delivered: false,
        statusCode: null,
        latencyMs: Date.now() - startMs,
        error: message,
      };
    }

    const bodyString = JSON.stringify({
      event,
      timestamp: new Date().toISOString(),
      data,
    });
    const signingSecret =
      decryptSecret(
        hook.signingSecret as string | undefined,
        hook.companyId ? String(hook.companyId) : undefined,
      ) || '';
    const signature = createHmac('sha256', signingSecret)
      .update(bodyString)
      .digest('hex');

    let lastStatusCode: number | null = null;
    let lastError: string | null = null;
    let delivered = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const response = await fetch(hook.targetUrl as string, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-JustiMobile-Event': event,
            'X-JustiMobile-Signature': `sha256=${signature}`,
          },
          body: bodyString,
          signal: AbortSignal.timeout(5000),
        });
        lastStatusCode = response.status;
        if (response.ok) {
          delivered = true;
          lastError = null;
          break;
        }
        lastError = `HTTP ${response.status}`;
        if (response.status >= 500 && attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 350));
          continue;
        }
        break;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 350));
          continue;
        }
      }
    }

    if (!delivered) {
      this.logger.warn(
        `Fallo al enviar webhook "${hook.name as string}" (${hook.targetUrl as string}): ${lastError ?? 'Error desconocido'}`,
      );
    }

    this.connection.db
      ?.collection(COLLECTION_NAMES.WEBHOOKS)
      .updateOne(
        { _id: hook._id as Types.ObjectId },
        {
          $set: {
            lastTriggeredAt: new Date(),
            lastStatusCode,
            lastError,
            updatedAt: new Date(),
          },
        },
      )
      .catch(() => undefined);

    return {
      delivered,
      statusCode: lastStatusCode,
      latencyMs: Date.now() - startMs,
      error: lastError,
    };
  }

  async dispatchWebhookEvent(
    event: WebhookEvent,
    data: Record<string, unknown>,
    companyId?: string | null,
  ): Promise<void> {
    if (!this.connection.db) return;

    try {
      const resolvedCompanyId =
        companyId ?? (data?.companyId ? String(data.companyId) : null);
      const companyObjectId = parseCompanyObjectId(resolvedCompanyId);
      const hookFilter: Record<string, unknown> = {
        isActive: true,
        events: event,
        ...(companyObjectId
          ? {
              $or: [
                { companyId: companyObjectId },
                { companyId: null },
                { companyId: { $exists: false } },
              ],
            }
          : {
              $or: [{ companyId: null }, { companyId: { $exists: false } }],
            }),
      };

      const hooks = await this.connection.db
        .collection(COLLECTION_NAMES.WEBHOOKS)
        .find(hookFilter)
        .toArray();

      for (const hook of hooks) {
        void this.sendSignedWebhook(
          hook as Record<string, unknown>,
          event,
          data,
          2,
        );
      }
    } catch (err) {
      this.logger.warn(`Error buscando webhooks para ${event}: ${String(err)}`);
    }
  }
}
