import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { randomBytes } from 'crypto';
import { Connection, Types } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import {
  assertSafeWebhookUrl,
  decryptSecret,
  encryptSecret,
} from '../../../common/helpers/crypto.helper';
import {
  assertActorTenantScope,
  applyTenantFilter,
  parseCompanyObjectId,
} from '../../../common/helpers/tenant.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { CreateWebhookDto } from '../dto/master.dto';
import { AuditService } from './audit.service';
import { WebhookDeliveryService } from './webhook-delivery.service';

@Injectable()
export class WebhooksService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly auditService: AuditService,
    private readonly deliveryService: WebhookDeliveryService,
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

    const scopedCompanyId = assertActorTenantScope(
      actor,
      dto.companyId ?? actor.companyId,
    );
    const doc = {
      _id: id,
      companyId: parseCompanyObjectId(dto.companyId ?? actor.companyId ?? null),
      name: dto.name,
      targetUrl: dto.targetUrl,
      signingSecret: encryptSecret(signingSecret, scopedCompanyId),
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

  async listWebhooks(actor: AuthenticatedUser, companyId?: string | null) {
    const scopedCompanyId = assertActorTenantScope(actor, companyId);
    const filter: Record<string, unknown> = {};
    applyTenantFilter(filter, scopedCompanyId);
    const docs = await this.db
      .collection(COLLECTION_NAMES.WEBHOOKS)
      .find(filter)
      .sort({ createdAt: -1 })
      .toArray();

    return docs.map((hook) => {
      const plain = decryptSecret(
        hook.signingSecret as string | undefined,
        hook.companyId ? String(hook.companyId) : undefined,
      );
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

    const scopedCompanyId = assertActorTenantScope(actor);
    const deleteFilter: Record<string, unknown> = { _id: new Types.ObjectId(id) };
    applyTenantFilter(deleteFilter, scopedCompanyId);
    const res = await this.db
      .collection(COLLECTION_NAMES.WEBHOOKS)
      .findOneAndDelete(deleteFilter);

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

  async testWebhook(id: string, actor: AuthenticatedUser) {
    if (!Types.ObjectId.isValid(id)) {
      throw new BadRequestException('ID de webhook inválido');
    }

    const scopedCompanyId = assertActorTenantScope(actor);
    const findFilter: Record<string, unknown> = { _id: new Types.ObjectId(id) };
    applyTenantFilter(findFilter, scopedCompanyId);
    const hook = await this.db
      .collection(COLLECTION_NAMES.WEBHOOKS)
      .findOne(findFilter);

    if (!hook) {
      throw new NotFoundException('Webhook no encontrado');
    }

    const result = await this.deliveryService.sendSignedWebhook(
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
    return this.deliveryService.dispatchWebhookEvent(event, data, companyId);
  }
}
