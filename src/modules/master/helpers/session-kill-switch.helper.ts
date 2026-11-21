import { AuthenticatedUser, UserRole } from '../../../common/enums/role.enum';
import { ConnectedMongoDb } from '../../../common/helpers/mongo.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { AuditService } from '../services/audit.service';

export async function executeSessionKillSwitch(params: {
  db: ConnectedMongoDb;
  auditService: AuditService;
  actor: AuthenticatedUser;
  onPersisted?: (now: Date, killSwitchTimestampSec: number) => void;
}): Promise<{ revokedUsersCount: number; executedAt: string }> {
  const now = new Date();
  const res = await params.db.collection(COLLECTION_NAMES.USERS).updateMany(
    { role: { $ne: UserRole.MASTER } },
    {
      $set: {
        refreshTokenHash: null,
        updatedAt: now,
      },
    },
  );

  await params.db.collection(COLLECTION_NAMES.SYSTEM_SETTINGS).updateOne(
    { key: 'GLOBAL_CONFIG' },
    {
      $set: {
        lastKillSwitchAt: now,
        updatedAt: now,
      },
    },
  );

  params.onPersisted?.(now, Math.ceil(now.getTime() / 1000));

  await params.auditService.recordAuditLog({
    action: 'KILL_SWITCH_REVOKE_ALL_SESSIONS',
    actor: params.actor,
    targetCollection: COLLECTION_NAMES.USERS,
    targetId: 'ALL_NON_MASTER_USERS',
    metadata: { revokedSessionsCount: res.modifiedCount },
  });

  return {
    revokedUsersCount: res.modifiedCount,
    executedAt: now.toISOString(),
  };
}
