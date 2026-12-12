import { AsyncLocalStorage } from 'node:async_hooks';
import { AuthenticatedUser, UserRole } from '../enums/role.enum';

export interface TenantContext {
  companyId: string | null;
  actor: AuthenticatedUser;
  isGlobal: boolean;
  isApiKey: boolean;
}

const tenantStorage = new AsyncLocalStorage<TenantContext>();

export function runInTenantContext<T>(
  context: TenantContext,
  work: () => T,
): T {
  return tenantStorage.run(context, work);
}

export function getTenantContext(): TenantContext | null {
  return tenantStorage.getStore() ?? null;
}

export function createTenantContext(
  actor: AuthenticatedUser,
): TenantContext {
  const companyId =
    actor.companyId && typeof actor.companyId === 'string'
      ? actor.companyId
      : null;
  return {
    companyId,
    actor,
    isGlobal: actor.role === UserRole.MASTER && !actor.isApiKey && !companyId,
    isApiKey: Boolean(actor.isApiKey),
  };
}
