import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { createHmac, randomBytes } from 'crypto';
import { Connection, Types } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import {
  assertSafeWebhookUrl,
  decryptSecret,
  encryptSecret,
} from '../../../common/helpers/crypto.helper';
import {
  applyTenantFilter,
  parseCompanyObjectId,
} from '../../../common/helpers/tenant.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { CreateWebhookDto } from '../dto/master.dto';
import { AuditService } from './audit.service';

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly auditService: AuditService,
  ) {}

  private get db() {
    if (!this.connection.db) {
      throw new ServiceUnavailableException('Base de datos no conectada');
    }
    return this.connection.db;
  }

  async createWebhook(dto: CreateWebhookDto, actor: AuthenticatedUser) {
    assertSafeWebhookUrl(dto.targetUrl);
    const now = new Date();
    const signingSecret = `whsec_${randomBytes(20).toString('hex')}`;
    const id = new Types.ObjectId();

    const doc = {
      _id: id,
      companyId: parseCompanyObjectId(dto.companyId ?? actor.companyId ?? null),
      name: dto.name,
      targetUrl: dto.targetUrl,
      signingSecret: encryptSecret(signingSecret),
      events: dto.events,
      isActive: true,
      lastTriggeredAt: null,
      lastStatusCode: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };

    await this.db.collection(COLLECTION_NAMES.WEBHOOKS).insertOne(doc);

    await this.auditService.recordAuditLog({
      action: 'WEBHOOK_CREATED',
      actor,
      targetCollection: COLLECTION_NAMES.WEBHOOKS,
      targetId: id.toString(),
      metadata: {
        name: dto.name,
        targetUrl: dto.targetUrl,
        events: dto.events,
      },
    });

    // Devolver el signingSecret en claro una única vez al crearlo
    return {
      ...doc,
      signingSecret,
    };
  }

  async listWebhooks(companyId?: string | null) {
    const filter: Record<string, unknown> = {};
    applyTenantFilter(filter, companyId);
    const docs = await this.db
      .collection(COLLECTION_NAMES.WEBHOOKS)
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    return docs.map((hook) => {
      const plain = decryptSecret(hook.signingSecret as string | undefined);
      const masked = plain
        ? `${plain.slice(0, 10)}****${plain.slice(-4)}`
        : 'whsec_****';
      return {
        ...hook,
        signingSecret: masked,
      };
    });
  }

  async deleteWebhook(id: string, actor: AuthenticatedUser) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('ID de webhook inválido');
    }

    const res = await this.db
      .collection(COLLECTION_NAMES.WEBHOOKS)
      .findOneAndDelete({ _id: new Types.ObjectId(id) });

    if (!res) {
      throw new NotFoundException('Webhook no encontrado');
    }

    await this.auditService.recordAuditLog({
      action: 'WEBHOOK_DELETED',
      actor,
      targetCollection: COLLECTION_NAMES.WEBHOOKS,
      targetId: id,
      metadata: { name: res.name, targetUrl: res.targetUrl },
    });

    return { deleted: true, id };
  }

  private async sendSignedWebhook(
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
      const msg = err instanceof Error ? err.message : 'URL de webhook insegura';
      this.logger.warn(
        `Webhook omitido por URL insegura (anti-SSRF): ${String(hook.name)}`,
      );
      return {
        delivered: false,
        statusCode: null,
        latencyMs: Date.now() - startMs,
        error: msg,
      };
    }

    const bodyString = JSON.stringify({
      event,
      timestamp: new Date().toISOString(),
      data,
    });
    const signingSecret =
      decryptSecret(hook.signingSecret as string | undefined) || '';
    const signature = createHmac('sha256', signingSecret)
      .update(bodyString)
      .digest('hex');

    let lastStatusCode: number | null = null;
    let lastError: string | null = null;
    let delivered = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(hook.targetUrl as string, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-JustiMobile-Event': event,
            'X-JustiMobile-Signature': `sha256=${signature}`,
          },
          body: bodyString,
          signal: AbortSignal.timeout(5000),
        });
        lastStatusCode = res.status;
        if (res.ok) {
          delivered = true;
          lastError = null;
          break;
        }
        lastError = `HTTP ${res.status}`;
        if (res.status >= 500 && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 350));
          continue;
        }
        break;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 350));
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

  async testWebhook(id: string, actor: AuthenticatedUser) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('ID de webhook inválido');
    }

    const hook = await this.db
      .collection(COLLECTION_NAMES.WEBHOOKS)
      .findOne({ _id: new Types.ObjectId(id) });

    if (!hook) {
      throw new NotFoundException('Webhook no encontrado');
    }

    const result = await this.sendSignedWebhook(
      hook as Record<string, unknown>,
      'webhook.test',
      {
        webhookId: id,
        name: hook.name,
        testedBy: actor.email,
      },
      1,
    );

    await this.auditService.recordAuditLog({
      action: 'WEBHOOK_TESTED',
      actor,
      targetCollection: COLLECTION_NAMES.WEBHOOKS,
      targetId: id,
      metadata: {
        name: hook.name,
        delivered: result.delivered,
        statusCode: result.statusCode,
        error: result.error,
      },
    });

    return {
      id,
      ...result,
    };
  }

  async dispatchWebhookEvent(
    event: 'sale.completed' | 'sale.cancelled' | 'customer.discount_assigned',
    data: Record<string, unknown>,
    companyId?: string | null,
  ): Promise<void> {
    if (!this.connection.db) return;

    try {
      const resolvedCompanyId =
        companyId ?? (data?.companyId ? String(data.companyId) : null);
      const companyObjId = parseCompanyObjectId(resolvedCompanyId);
      const hookFilter: Record<string, unknown> = {
        isActive: true,
        events: event,
        ...(companyObjId
          ? {
              $or: [
                { companyId: companyObjId },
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

      if (hooks.length === 0) return;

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
