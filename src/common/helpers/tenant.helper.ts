import {
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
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
  if (!db) {
    throw new ServiceUnavailableException('No se pudo validar la empresa.');
  }
  if (!companyId || !Types.ObjectId.isValid(companyId)) {
    throw new ForbiddenException({
      code: 'TENANT_CONTEXT_INVALID',
      message: 'La sesión no tiene una empresa válida asignada.',
    });
  }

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

  const col = db.collection(COLLECTION_NAMES.COMPANIES);
  if (!col || typeof col.findOne !== 'function') {
    throw new ServiceUnavailableException(
      'No se pudo validar el estado de la empresa.',
    );
  }
  const company = await col.findOne(
    { _id: new Types.ObjectId(companyId) },
    { projection: { status: 1 } },
  );
  if (!company || typeof company.status !== 'string') {
    throw new ForbiddenException({
      code: 'COMPANY_UNAVAILABLE',
      message: 'La empresa no existe o no está disponible.',
    });
  }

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
  if (!user) {
    throw new ForbiddenException(
      'La operación requiere un usuario autenticado.',
    );
  }

  const requestedCompanyId = explicitCompanyId?.trim() || null;
  if (requestedCompanyId && !Types.ObjectId.isValid(requestedCompanyId)) {
    throw new ForbiddenException('La empresa seleccionada no es válida.');
  }
  const normalizedRequested = requestedCompanyId
    ? new Types.ObjectId(requestedCompanyId).toString()
    : null;

  if (user.role === UserRole.MASTER && !user.isApiKey) {
    if (normalizedRequested) return normalizedRequested;
    if (user.companyId && !Types.ObjectId.isValid(user.companyId)) {
      throw new ForbiddenException('La empresa de la sesión no es válida.');
    }
    return user.companyId
      ? new Types.ObjectId(user.companyId).toString()
      : null;
  }

  if (!user.companyId || !Types.ObjectId.isValid(user.companyId)) {
    throw new ForbiddenException({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'La cuenta no tiene una empresa válida asignada.',
    });
  }
  const actorCompanyId = new Types.ObjectId(user.companyId).toString();
  if (normalizedRequested && actorCompanyId !== normalizedRequested) {
    throw new ForbiddenException(
      'No tienes permisos para acceder a datos de otra empresa.',
    );
  }
  return actorCompanyId;
}

export function getEffectiveTenantCompanyId(
  fallbackActor?: AuthenticatedUser | null,
): string | null {
  const context = getTenantContext();
  const actor = context?.actor ?? fallbackActor;
  const companyId = context
    ? context.companyId
    : fallbackActor?.companyId ?? null;

  if (actor?.role === UserRole.MASTER && !actor.isApiKey) {
    if (companyId && !Types.ObjectId.isValid(companyId)) {
      throw new ForbiddenException('La empresa del contexto no es válida.');
    }
    return companyId ? new Types.ObjectId(companyId).toString() : null;
  }
  if (!actor || !companyId || !Types.ObjectId.isValid(companyId)) {
    throw new ForbiddenException({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'La operación requiere una empresa válida.',
    });
  }
  return companyId;
}

export function assertActorTenantScope(
  actor: AuthenticatedUser | null | undefined,
  companyId?: string | null,
): string | null {
  if (!actor) {
    throw new ForbiddenException(
      'La operación requiere un actor autenticado.',
    );
  }
  if (companyId && !Types.ObjectId.isValid(companyId)) {
    throw new ForbiddenException('La empresa seleccionada no es válida.');
  }
  const requestedCompanyId = companyId
    ? new Types.ObjectId(companyId).toString()
    : null;
  const effectiveCompanyId =
    requestedCompanyId
      ? requestedCompanyId
      : getEffectiveTenantCompanyId(actor);

  if (actor.role === UserRole.MASTER && !actor.isApiKey) {
    return effectiveCompanyId;
  }

  if (!actor.companyId || !Types.ObjectId.isValid(actor.companyId)) {
    throw new ForbiddenException({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'La cuenta no tiene una empresa válida asignada.',
    });
  }
  const actorCompanyId = new Types.ObjectId(actor.companyId).toString();
  if (effectiveCompanyId !== actorCompanyId) {
    throw new ForbiddenException(
      'No tienes permisos para acceder a datos de otra empresa.',
    );
  }

  return actorCompanyId;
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
  if (!actor) {
    throw new ForbiddenException(
      'La operación requiere un actor autenticado.',
    );
  }
  if (actor.role === UserRole.MASTER && !actor.isApiKey) return;
  if (!actor.companyId || !Types.ObjectId.isValid(actor.companyId)) {
    throw new ForbiddenException({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'La cuenta no tiene una empresa válida asignada.',
    });
  }
  const resId =
    resourceCompanyId instanceof Types.ObjectId
      ? resourceCompanyId.toString()
      : typeof resourceCompanyId === 'string'
        ? resourceCompanyId
        : null;

  if (
    !resId ||
    !Types.ObjectId.isValid(resId) ||
    resId !== new Types.ObjectId(actor.companyId).toString()
  ) {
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
