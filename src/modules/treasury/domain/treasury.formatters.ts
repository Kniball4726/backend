import { ForbiddenException } from '@nestjs/common';
import {
  AuthenticatedUser,
  BranchName,
  UserRole,
} from '../../../common/enums/role.enum';
import { centsToPesos } from '../../../common/helpers/money.helper';

export function formatRegisterDoc(doc: Record<string, unknown>) {
  const initialCents = Number(doc.initialBalanceCents || 0);
  const currentCents = Number(doc.currentBalanceCents || 0);
  const openedDate =
    doc.openedAt instanceof Date
      ? doc.openedAt
      : new Date(String(doc.openedAt));
  const closedDate = doc.closedAt
    ? doc.closedAt instanceof Date
      ? doc.closedAt
      : new Date(String(doc.closedAt))
    : null;

  return {
    id: String(doc._id),
    _id: String(doc._id),
    userId: doc.userId ? String(doc.userId) : null,
    userFullName: String(doc.userFullName || 'Operador'),
    branch: String(doc.branch || BranchName.LOCALES),
    boxType: doc.boxType as 'Ventas Sucursal' | 'Caja Consolidada',
    openedAt: openedDate.toLocaleString('es-AR'),
    openedAtIso: openedDate.toISOString(),
    closedAt: closedDate ? closedDate.toLocaleString('es-AR') : null,
    closedAtIso: closedDate ? closedDate.toISOString() : null,
    status: doc.status as 'ABIERTA' | 'CERRADA',
    initialBalanceCents: initialCents,
    currentBalanceCents: currentCents,
    initialBalance: centsToPesos(initialCents),
    currentBalance: centsToPesos(currentCents),
    observations: String(doc.observations || ''),
  };
}

export function formatOperationDoc(doc: Record<string, unknown>) {
  const amountCents = Number(doc.amountCents || 0);
  const createdDate =
    doc.createdAt instanceof Date
      ? doc.createdAt
      : new Date(String(doc.createdAt));

  return {
    id: String(doc._id),
    _id: String(doc._id),
    registerId: doc.registerId ? String(doc.registerId) : null,
    userId: doc.userId ? String(doc.userId) : null,
    userFullName: String(doc.userFullName || 'Operador'),
    branch: String(doc.branch || BranchName.LOCALES),
    type: doc.type as
      | 'INGRESO_EXTRAORDINARIO'
      | 'EGRESO_EXTRAORDINARIO'
      | 'TRANSFERENCIA_CAJAS'
      | 'GASTO',
    category: doc.category ? String(doc.category) : undefined,
    amountCents,
    amount: centsToPesos(amountCents),
    detail: String(doc.detail || ''),
    createdAt: createdDate.toLocaleString('es-AR'),
    createdAtIso: createdDate.toISOString(),
  };
}

export function resolveTreasuryBranch(
  user: AuthenticatedUser,
  requestedBranch?: string,
): string {
  if (user.role === UserRole.CASHIER) {
    return user.branch || BranchName.LOCALES;
  }
  return (requestedBranch || user.branch || BranchName.LOCALES)
    .trim()
    .toUpperCase();
}

export function assertRegisterOwnership(
  registerDoc: Record<string, unknown>,
  user: AuthenticatedUser,
  errorMessage: string,
): void {
  if (
    user.role === UserRole.CASHIER &&
    registerDoc.userId &&
    String(registerDoc.userId) !== user.sub
  ) {
    throw new ForbiddenException(errorMessage);
  }
}
