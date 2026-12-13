import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcryptjs';
import { Connection, Model, Types } from 'mongoose';
import {
  AuthenticatedUser,
  BranchName,
  UserRole,
} from '../../common/enums/role.enum';
import {
  assertActorTenantScope,
  assertSameTenant,
} from '../../common/helpers/tenant.helper';
import { AuditService } from '../master/services/audit.service';
import {
  assertCanCreateRole,
  assertCanManageUserRole,
  filterVisibleUsersForRole,
  formatCreatedUserResponse,
  formatUserSummary,
  normalizeUserRequester,
  RawUserRecord,
  UserSummary,
} from './domain/user-access.policy';
import { CreateUserDto } from './dto/user.dto';
import {
  buildUsersListQuery,
  resolveCompanyForNewUser,
} from './helpers/user-tenant.helper';
import { User, UserDocument } from './schemas/user.schema';

export { UserSummary };

@Injectable()
export class UsersService {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<UserDocument>,
    @Optional() @InjectConnection() private readonly connection?: Connection,
    @Optional() private readonly auditService?: AuditService,
  ) {}

  private buildUserScopeFilter(
    requester: AuthenticatedUser | undefined,
  ): Record<string, unknown> {
    if (!requester) {
      throw new ForbiddenException(
        'La operación requiere un actor autenticado.',
      );
    }
    if (requester.role === UserRole.MASTER && !requester.isApiKey) {
      return {};
    }
    const companyId = assertActorTenantScope(requester);
    if (!companyId) {
      throw new ForbiddenException(
        'La cuenta no tiene una empresa asignada.',
      );
    }
    return { companyId: new Types.ObjectId(companyId) };
  }

  async create(dto: CreateUserDto, requester?: AuthenticatedUser | UserRole) {
    const { role: requesterRole, user: requesterUser, isMaster } =
      normalizeUserRequester(requester);

    assertCanCreateRole(dto.role, requesterRole);
    if (requesterRole !== UserRole.MASTER) {
      assertActorTenantScope(requesterUser);
    }

    const email = dto.email.toLowerCase();
    const existing = await this.userModel.findOne({ email }).lean();
    if (existing) {
      throw new ConflictException(
        `Ya existe un usuario registrado con el correo ${dto.email}`,
      );
    }

    const { companyId, companyName } = await resolveCompanyForNewUser({
      requesterRole,
      requesterUser,
      requestedCompanyId: dto.companyId,
      db: this.connection?.db,
    });
    if (!companyId) {
      throw new BadRequestException(
        'Debe asignar una empresa activa al usuario.',
      );
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);
    const created = await this.userModel.create({
      email,
      passwordHash,
      fullName: dto.fullName,
      role: dto.role,
      branch: dto.branch ?? BranchName.LOCALES,
      companyId,
      companyName,
      refreshTokenHash: null,
      isActive: true,
    });

    return formatCreatedUserResponse(created, isMaster);
  }

  async assignBranch(
    userId: string,
    branch: BranchName,
    requester?: AuthenticatedUser | UserRole,
  ): Promise<UserSummary> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new NotFoundException('ID de usuario inválido');
    }

    const { role: requesterRole, user: requesterUser, isMaster } =
      normalizeUserRequester(requester);
    const scopeFilter = this.buildUserScopeFilter(requesterUser);

    const targetFilter = {
      _id: new Types.ObjectId(userId),
      ...scopeFilter,
    };
    const existing = await this.userModel.findOne(targetFilter).lean();
    if (!existing) {
      throw new NotFoundException('Usuario no encontrado');
    }

    assertCanManageUserRole(existing.role, requesterRole);
    assertSameTenant(
      existing.companyId,
      requesterUser,
      'No tienes permiso para modificar operadores de otra empresa.',
    );

    const updated = await this.userModel
      .findOneAndUpdate(targetFilter, { $set: { branch } }, {
        returnDocument: 'after',
      })
      .select('-passwordHash -refreshTokenHash')
      .lean();
    if (!updated) {
      throw new NotFoundException('Usuario no encontrado');
    }

    return formatUserSummary(updated as unknown as RawUserRecord, isMaster);
  }

  async updateStatus(
    userId: string,
    isActive: boolean,
    requester?: AuthenticatedUser | UserRole,
  ): Promise<UserSummary> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new NotFoundException('ID de usuario inválido');
    }

    const { role: requesterRole, user: requesterUser, isMaster } =
      normalizeUserRequester(requester);
    const scopeFilter = this.buildUserScopeFilter(requesterUser);

    if (requesterUser?.sub === userId && !isActive) {
      throw new BadRequestException(
        'No puedes desactivar tu propia cuenta de usuario activa.',
      );
    }

    const targetFilter = {
      _id: new Types.ObjectId(userId),
      ...scopeFilter,
    };
    const existing = await this.userModel.findOne(targetFilter).lean();
    if (!existing) {
      throw new NotFoundException('Usuario no encontrado');
    }

    assertCanManageUserRole(existing.role, requesterRole);
    assertSameTenant(
      existing.companyId,
      requesterUser,
      'No tienes permiso para modificar operadores de otra empresa.',
    );

    const updateSet: Record<string, unknown> = { isActive };
    if (!isActive) {
      updateSet.refreshTokenHash = null;
    }

    const updated = await this.userModel
      .findOneAndUpdate(targetFilter, { $set: updateSet }, {
        returnDocument: 'after',
      })
      .select('-passwordHash -refreshTokenHash')
      .lean();
    if (!updated) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (requesterUser) {
      await this.auditService?.recordAuditLog({
        action: isActive ? 'USER_ACTIVATED' : 'USER_DEACTIVATED',
        actor: requesterUser,
        targetCollection: 'users',
        targetId: userId,
        companyId: existing.companyId ? String(existing.companyId) : null,
        metadata: { targetEmail: existing.email, isActive },
      });
    }

    return formatUserSummary(updated as unknown as RawUserRecord, isMaster);
  }

  async resetPassword(
    userId: string,
    newPassword: string,
    requester?: AuthenticatedUser | UserRole,
  ): Promise<{ updated: boolean }> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new NotFoundException('ID de usuario inválido');
    }

    const { role: requesterRole, user: requesterUser } =
      normalizeUserRequester(requester);
    const scopeFilter = this.buildUserScopeFilter(requesterUser);

    const targetFilter = {
      _id: new Types.ObjectId(userId),
      ...scopeFilter,
    };
    const existing = await this.userModel.findOne(targetFilter).lean();
    if (!existing) {
      throw new NotFoundException('Usuario no encontrado');
    }

    assertCanManageUserRole(existing.role, requesterRole);
    assertSameTenant(
      existing.companyId,
      requesterUser,
      'No tienes permiso para restablecer la clave de un operador de otra empresa.',
    );

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await this.userModel
      .findOneAndUpdate(targetFilter, {
        $set: { passwordHash, refreshTokenHash: null },
      })
      .exec();

    if (requesterUser) {
      await this.auditService?.recordAuditLog({
        action: 'USER_PASSWORD_RESET',
        actor: requesterUser,
        targetCollection: 'users',
        targetId: userId,
        companyId: existing.companyId ? String(existing.companyId) : null,
        metadata: { targetEmail: existing.email },
      });
    }

    return { updated: true };
  }

  async delete(
    userId: string,
    requester?: AuthenticatedUser | UserRole,
  ): Promise<{ deleted: boolean; id: string; email: string }> {
    if (!Types.ObjectId.isValid(userId)) {
      throw new NotFoundException('ID de usuario inválido');
    }

    const { role: requesterRole, user: requesterUser } =
      normalizeUserRequester(requester);
    const scopeFilter = this.buildUserScopeFilter(requesterUser);

    if (requesterUser?.sub === userId) {
      throw new BadRequestException(
        'No puedes eliminar tu propia cuenta de usuario activa.',
      );
    }

    const targetFilter = {
      _id: new Types.ObjectId(userId),
      ...scopeFilter,
    };
    const existing = await this.userModel.findOne(targetFilter).lean();
    if (!existing) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (existing.role === UserRole.MASTER) {
      throw new BadRequestException(
        'No se puede eliminar un usuario con rol MASTER.',
      );
    }

    assertCanManageUserRole(existing.role, requesterRole);
    assertSameTenant(
      existing.companyId,
      requesterUser,
      'No tienes permiso para eliminar operadores de otra empresa.',
    );

    await this.userModel.findOneAndDelete(targetFilter).exec();

    if (requesterUser) {
      await this.auditService?.recordAuditLog({
        action: 'USER_DELETED',
        actor: requesterUser,
        targetCollection: 'users',
        targetId: userId,
        companyId: existing.companyId ? String(existing.companyId) : null,
        metadata: {
          targetEmail: existing.email,
          targetFullName: existing.fullName,
          targetRole: existing.role,
        },
      });
    }

    return {
      deleted: true,
      id: userId,
      email: existing.email,
    };
  }

  async updatePasswordHash(
    userId: string,
    passwordHash: string,
    refreshTokenHash: string | null = null,
  ): Promise<void> {
    await this.userModel
      .findByIdAndUpdate(userId, {
        $set: { passwordHash, refreshTokenHash },
      })
      .exec();
  }

  async findAll(
    requester?: AuthenticatedUser | UserRole,
    companyIdFilter?: string,
  ): Promise<UserSummary[]> {
    const { role: requesterRole, user: requesterUser, isMaster } =
      normalizeUserRequester(requester);
    const query = buildUsersListQuery({
      requesterRole,
      requesterUser,
      companyIdFilter,
    });

    const users = await this.userModel
      .find(query)
      .select('-passwordHash -refreshTokenHash')
      .sort({ createdAt: -1 })
      .lean();

    return filterVisibleUsersForRole(users, requesterRole).map((u) =>
      formatUserSummary(u as unknown as RawUserRecord, isMaster),
    );
  }

  async findByEmail(email: string): Promise<UserDocument | null> {
    return this.userModel.findOne({ email: email.toLowerCase() }).exec();
  }

  async findById(id: string): Promise<UserDocument> {
    if (!Types.ObjectId.isValid(id)) {
      throw new NotFoundException('ID de usuario inválido');
    }
    const user = await this.userModel.findById(id).exec();
    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }
    return user;
  }

  async updateRefreshTokenHash(
    userId: string,
    refreshTokenHash: string | null,
  ): Promise<void> {
    await this.userModel
      .findByIdAndUpdate(userId, { $set: { refreshTokenHash } })
      .exec();
  }
}
