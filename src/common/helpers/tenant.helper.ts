import { ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { AuthenticatedUser, UserRole } from '../enums/role.enum';
import { COLLECTION_NAMES } from '../../database/json-schemas/constants';
import { getTenantContext } from '../context/tenant-context';

const COMPANY_STATUS_CACHE_TTL_MS = 15_000;
const companyStatusCache = new Map<
  string,
  { status: string; expiresAt: number }
>();

export function invalidateCompanyStatusCache(companyId?: string | null): void {
  if (!companyId) {
    companyStatusCache.clear();
    return;
  }
  companyStatusCache.delete(companyId);
}

/**
 * Verifica que la empresa asociada no esté suspendida/inactiva (con caché breve de 15s).
 */
export async function assertCompanyIsActive(
  db: { collection: (name: string) => any } | undefined,
  companyId?: string | null,
): Promise<void> {
  if (!db || !companyId || !Types.ObjectId.isValid(companyId)) return;

  const now = Date.now();
  const cached = companyStatusCache.get(companyId);
  if (cached && now < cached.expiresAt) {
    if (cached.status !== 'ACTIVE') {
      throw new ForbiddenException({
        code: 'COMPANY_SUSPENDED',
        message:
          'La empresa se encuentra suspendida o inactiva. Contacta al administrador del sistema.',
      });
    }
    return;
  }

  try {
    const col = db.collection(COLLECTION_NAMES.COMPANIES);
    if (!col || typeof col.findOne !== 'function') return;
    const company = await col.findOne(
      { _id: new Types.ObjectId(companyId) },
      { projection: { status: 1 } },
    );
    if (!company || typeof company.status !== 'string') return;

    companyStatusCache.set(companyId, {
      status: company.status,
      expiresAt: now + COMPANY_STATUS_CACHE_TTL_MS,
    });

    if (company.status !== 'ACTIVE') {
      throw new ForbiddenException({
        code: 'COMPANY_SUSPENDED',
        message:
          'La empresa se encuentra suspendida o inactiva. Contacta al administrador del sistema.',
      });
    }
  } catch (err) {
    if (err instanceof ForbiddenException) throw err;
  }
}

export function parseCompanyObjectId(
  companyId?: string | null,
): Types.ObjectId | null {
  if (!companyId || !Types.ObjectId.isValid(companyId)) {
    return null;
  }
  return new Types.ObjectId(companyId);
}

/**
 * Aplica filtro multi-tenant `companyId` cuando el usuario/token pertenece a una empresa.
 * Los usuarios MASTER globales (o legacy sin companyId) mantienen vista global salvo filtro explícito.
 */
export function resolveScopedCompanyId(
  user?: AuthenticatedUser | null,
  explicitCompanyId?: string | null,
): string | null {
  if (explicitCompanyId && Types.ObjectId.isValid(explicitCompanyId)) {
    if (
      user &&
      user.role !== UserRole.MASTER &&
      user.companyId &&
      user.companyId !== explicitCompanyId
    ) {
      throw new ForbiddenException(
        'No tienes permisos para acceder a datos de otra empresa.',
      );
    }
    return explicitCompanyId;
  }

  if (!user) return null;
  if (user.role === UserRole.MASTER && !user.isApiKey) {
    return user.companyId && Types.ObjectId.isValid(user.companyId)
      ? user.companyId
      : null;
  }

  return user.companyId && Types.ObjectId.isValid(user.companyId)
    ? user.companyId
    : null;
}

export function getEffectiveTenantCompanyId(
  fallbackActor?: AuthenticatedUser | null,
): string | null {
  const context = getTenantContext();
  const companyId = context?.companyId ?? fallbackActor?.companyId ?? null;
  return companyId && Types.ObjectId.isValid(companyId) ? companyId : null;
}

export function assertActorTenantScope(
  actor: AuthenticatedUser | null | undefined,
  companyId?: string | null,
): string | null {
  if (!actor) return null;
  const effectiveCompanyId =
    companyId && Types.ObjectId.isValid(companyId)
      ? companyId
      : getEffectiveTenantCompanyId(actor);

  if (actor.role !== UserRole.MASTER || actor.isApiKey) {
    if (
      actor.companyId &&
      effectiveCompanyId &&
      actor.companyId !== effectiveCompanyId
    ) {
      throw new ForbiddenException(
        'No tienes permisos para acceder a datos de otra empresa.',
      );
    }
  }

  return effectiveCompanyId;
}

export function applyTenantFilter(
  filter: Record<string, unknown>,
  companyId?: string | null,
): Record<string, unknown> {
  const companyObjId = parseCompanyObjectId(companyId);
  if (companyObjId) {
    filter.companyId = companyObjId;
  }
  return filter;
}

/**
 * Aplica filtro multi-tenant para catálogo (productos y categorías).
 * Permite acceder a los productos propios de la empresa Y a los productos/categorías base
 * que tienen companyId: null o inexistente (catálogo global cargado previamente).
 */
export function applyTenantCatalogFilter(
  filter: Record<string, unknown>,
  companyId?: string | null,
): Record<string, unknown> {
  const companyObjId = parseCompanyObjectId(companyId);
  if (!companyObjId) {
    return filter;
  }

  const tenantCondition = {
    $or: [
      { companyId: companyObjId },
      { companyId: null },
      { companyId: { $exists: false } },
    ],
  };

  if (Array.isArray(filter.$and)) {
    filter.$and.push(tenantCondition);
  } else if (filter.$or) {
    const existingOr = filter.$or;
    delete filter.$or;
    filter.$and = [{ $or: existingOr }, tenantCondition];
  } else {
    filter.$or = tenantCondition.$or;
  }

  return filter;
}

export function assertSameTenant(
  resourceCompanyId: unknown,
  actor?: AuthenticatedUser | null,
  message = 'No tienes permiso para acceder a recursos de otra empresa.',
): void {
  if (!actor) return;
  if (actor.role === UserRole.MASTER && !actor.isApiKey) return;
  if (!actor.companyId || !resourceCompanyId) return;

  const resId =
    typeof resourceCompanyId === 'object' &&
    resourceCompanyId !== null &&
    'toString' in resourceCompanyId
      ? String(resourceCompanyId.toString())
      : String(resourceCompanyId);

  if (resId !== actor.companyId) {
    throw new ForbiddenException(message);
  }
}

/**
 * Calcula el efectivo neto que efectivamente ingresa/sale del cajón de caja
 * (excluye pagos con tarjeta/QR y descuenta el vuelto entregado al cliente).
 */
export function computeNetCashDrawerCents(
  payments: Array<{ method: string; amountCents: number }> | undefined,
  totalCents: number,
): number {
  if (!Array.isArray(payments) || payments.length === 0) {
    return Math.max(0, totalCents);
  }
  let cashPaidCents = 0;
  let nonCashPaidCents = 0;
  for (const p of payments) {
    const amt = Math.max(0, Number(p.amountCents) || 0);
    if (String(p.method || '').toUpperCase() === 'CASH') {
      cashPaidCents += amt;
    } else {
      nonCashPaidCents += amt;
    }
  }
  return Math.max(0, Math.min(cashPaidCents, totalCents - nonCashPaidCents));
}
