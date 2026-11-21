import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  AuthenticatedUser,
  BranchName,
  UserRole,
} from '../../../common/enums/role.enum';

export interface UserSummary {
  _id: Types.ObjectId | string;
  email: string;
  fullName: string;
  role: UserRole;
  branch: BranchName;
  companyId?: string | null;
  companyName?: string | null;
  isActive?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface NormalizedUserRequester {
  role?: UserRole;
  user?: AuthenticatedUser;
  isMaster: boolean;
}

export interface RawUserRecord {
  _id: Types.ObjectId | string;
  email: string;
  fullName: string;
  role: UserRole;
  branch?: BranchName;
  companyId?: Types.ObjectId | string | null;
  companyName?: string | null;
  isActive?: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface CreatedUserRecord {
  _id: Types.ObjectId | string;
  email: string;
  fullName: string;
  role: UserRole;
  branch: BranchName;
  companyId?: Types.ObjectId | string | null;
  companyName?: string | null;
  isActive: boolean;
  createdAt: Date;
}

export function normalizeUserRequester(
  requester?: AuthenticatedUser | UserRole,
): NormalizedUserRequester {
  const role = typeof requester === 'string' ? requester : requester?.role;
  const user = typeof requester === 'object' ? requester : undefined;
  return {
    role,
    user,
    isMaster: role === UserRole.MASTER,
  };
}

export function assertCanCreateRole(
  targetRole: UserRole,
  requesterRole?: UserRole,
): void {
  if (targetRole === UserRole.ADMIN && requesterRole !== UserRole.MASTER) {
    throw new ForbiddenException(
      'Los administradores no tienen permisos para crear otros administradores. Solo el usuario MASTER puede crear administradores.',
    );
  }
}

export function assertCanManageUserRole(
  targetRole: UserRole,
  requesterRole?: UserRole,
): void {
  if (
    requesterRole !== UserRole.MASTER &&
    targetRole !== UserRole.CRM &&
    targetRole !== UserRole.CASHIER
  ) {
    throw new NotFoundException('Usuario no encontrado');
  }
}

export function filterVisibleUsersForRole<T extends { role: UserRole }>(
  users: T[],
  requesterRole?: UserRole,
): T[] {
  if (requesterRole === UserRole.MASTER) {
    return users;
  }
  return users.filter(
    (u) => u.role === UserRole.CRM || u.role === UserRole.CASHIER,
  );
}

export function formatCreatedUserResponse(
  created: CreatedUserRecord,
  isMaster: boolean,
) {
  return {
    id: created._id.toString(),
    email: created.email,
    fullName: created.fullName,
    role: created.role,
    branch: created.branch,
    companyId:
      isMaster && created.companyId ? created.companyId.toString() : null,
    companyName: isMaster ? created.companyName || null : null,
    isActive: created.isActive,
    createdAt: created.createdAt,
  };
}

export function formatUserSummary(
  doc: RawUserRecord,
  isMaster: boolean,
): UserSummary {
  return {
    ...doc,
    companyId: isMaster && doc.companyId ? doc.companyId.toString() : null,
    companyName: isMaster ? doc.companyName || null : null,
    branch: doc.branch || BranchName.LOCALES,
  };
}
