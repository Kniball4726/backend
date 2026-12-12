import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import {
  assertActorTenantScope,
  applyTenantFilter,
  parseCompanyObjectId,
} from '../../../common/helpers/tenant.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';

@Injectable()
export class AuditService {
  constructor(@InjectConnection() private readonly connection: Connection) {}

  private get db() {
    if (!this.connection.db) {
      throw new ServiceUnavailableException('Base de datos no conectada');
    }
    return this.connection.db;
  }

  async recordAuditLog(params: {
    action: string;
    actor: AuthenticatedUser;
    targetCollection?: string;
    targetId?: string;
    companyId?: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    if (!this.connection.db) return;

    const actorIdentifier =
      (params.actor.isApiKey
        ? params.actor.apiKeyPrefix || params.actor.email
        : params.actor.email) ||
      params.actor.sub ||
      'UNKNOWN_ACTOR';

    const resolvedCompanyId = assertActorTenantScope(
      params.actor,
      params.companyId !== undefined
        ? params.companyId
        : params.actor.companyId,
    );
    const companyObjId = parseCompanyObjectId(resolvedCompanyId);

    await this.connection.db.collection(COLLECTION_NAMES.AUDIT_LOGS).insertOne({
      _id: new Types.ObjectId(),
      companyId: companyObjId ?? null,
      action: params.action,
      actorType: params.actor.isApiKey ? 'API_KEY' : 'USER',
      actorIdentifier,
      targetCollection: params.targetCollection ?? null,
      targetId: params.targetId ?? null,
      metadata: params.metadata ?? null,
      createdAt: new Date(),
      updatedAt: null,
    });
  }

  async listAuditLogs(
    actor: AuthenticatedUser,
    limit = 100,
    companyId?: string | null,
    action?: string,
  ) {
    const scopedCompanyId = assertActorTenantScope(actor, companyId);
    const filter: Record<string, unknown> = {};
    applyTenantFilter(filter, scopedCompanyId);
    if (action && action.trim()) {
      filter.action = action.trim();
    }
    return this.db
      .collection(COLLECTION_NAMES.AUDIT_LOGS)
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(Math.min(Math.max(1, limit || 100), 500))
      .toArray();
  }
}
