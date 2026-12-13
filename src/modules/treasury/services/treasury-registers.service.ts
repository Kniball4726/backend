import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { ClientSession, Connection, Types } from 'mongoose';
import { AuthenticatedUser, UserRole } from '../../../common/enums/role.enum';
import {
  getConnectedDb,
  parseObjectIdOrThrow,
} from '../../../common/helpers/mongo.helper';
import {
  applyTenantFilter,
  assertSameTenant,
  parseCompanyObjectId,
  resolveScopedCompanyId,
} from '../../../common/helpers/tenant.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import {
  assertRegisterOwnership,
  formatRegisterDoc,
  resolveTreasuryBranch,
} from '../domain/treasury.formatters';
import { CloseRegisterDto, OpenRegisterDto } from '../dto/treasury.dto';
import {
  buildNewRegisterDoc,
  resolveOpeningInitialBalanceCents,
} from '../helpers/register-opening.helper';
import { TreasurySummaryService } from './treasury-summary.service';

@Injectable()
export class TreasuryRegistersService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly summaryService: TreasurySummaryService,
  ) {}

  formatRegister(doc: Record<string, unknown>) {
    return formatRegisterDoc(doc);
  }

  async listRegisters(
    user: AuthenticatedUser,
    branch?: string,
    status?: 'ABIERTA' | 'CERRADA',
    targetUserId?: string,
    options?: { from?: string; to?: string; page?: number; limit?: number },
  ) {
    const db = getConnectedDb(this.connection);
    const filter: Record<string, unknown> = {};
    applyTenantFilter(filter, resolveScopedCompanyId(user));

    if (branch?.trim()) filter.branch = branch.trim().toUpperCase();
    const userIdToFilter = user.role === UserRole.CASHIER ? user.sub : targetUserId;
    if (userIdToFilter && Types.ObjectId.isValid(userIdToFilter)) {
      filter.userId = new Types.ObjectId(userIdToFilter);
    }
    if (status) filter.status = status;

    if (options?.from || options?.to) {
      const openedRange: Record<string, Date> = {};
      if (options.from) {
        const d = new Date(options.from);
        if (!isNaN(d.getTime())) openedRange.$gte = d;
      }
      if (options.to) {
        const d = new Date(options.to);
        if (!isNaN(d.getTime())) openedRange.$lte = d;
      }
      if (Object.keys(openedRange).length > 0) {
        filter.openedAt = openedRange;
      }
    }

    const safeLimit = Math.min(Math.max(1, Number(options?.limit) || 100), 200);
    const safePage = Math.max(1, Number(options?.page) || 1);
    const skip = (safePage - 1) * safeLimit;

    const cursor = db
      .collection(COLLECTION_NAMES.CASH_REGISTERS)
      .find(filter)
      .sort({ openedAt: -1 });
    if (skip > 0 && typeof cursor.skip === 'function') {
      cursor.skip(skip);
    }
    const docs = await cursor.limit(safeLimit).toArray();

    return docs.map((d) => formatRegisterDoc(d as Record<string, unknown>));
  }

  async openRegister(dto: OpenRegisterDto, user: AuthenticatedUser) {
    const db = getConnectedDb(this.connection);
    const branch = resolveTreasuryBranch(user, dto.branch);
    const registersCol = db.collection(COLLECTION_NAMES.CASH_REGISTERS);
    const userObjId = Types.ObjectId.isValid(user.sub)
      ? new Types.ObjectId(user.sub)
      : null;

    const companyObjId = parseCompanyObjectId(resolveScopedCompanyId(user));

    const initialBalanceCents = await resolveOpeningInitialBalanceCents({
      registersCol,
      boxType: dto.boxType,
      branch,
      userObjId,
      companyObjId,
      user,
    });

    const doc = buildNewRegisterDoc({
      userObjId,
      companyObjId,
      userFullName: user.fullName,
      branch,
      boxType: dto.boxType,
      initialBalanceCents,
      observations: dto.observations,
    });

    await registersCol.insertOne(doc);
    return formatRegisterDoc(doc);
  }

  async closeRegister(
    registerId: string,
    user: AuthenticatedUser,
    dto?: CloseRegisterDto,
  ) {
    const regObjId = parseObjectIdOrThrow(registerId, 'ID de caja inválido');
    const registerFilter: Record<string, unknown> = { _id: regObjId };
    applyTenantFilter(registerFilter, resolveScopedCompanyId(user));
    const registersCol = getConnectedDb(this.connection).collection(
      COLLECTION_NAMES.CASH_REGISTERS,
    );
    const existing = await registersCol.findOne(registerFilter);
    if (!existing) throw new NotFoundException('Caja no encontrada');

    assertSameTenant(
      existing.companyId,
      user,
      'No tienes permiso para cerrar la caja de otra empresa.',
    );
    assertRegisterOwnership(
      existing,
      user,
      'No tienes permiso para realizar el cierre de caja de otro vendedor.',
    );
    if (existing.status === 'CERRADA') {
      throw new BadRequestException('Esta caja ya fue cerrada previamente.');
    }

    const summary = await this.summaryService.getRegisterSummary(
      registerId,
      user,
      dto?.declaredCash,
      existing,
    );

    const now = new Date();
    const updated = await registersCol.findOneAndUpdate(
      registerFilter,
      {
        $set: {
          status: 'CERRADA',
          closedAt: now,
          currentBalanceCents: summary.expectedCashCents,
          observations: dto?.observations?.trim() || existing.observations || null,
          closureSummary: summary,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' },
    );

    return {
      ...formatRegisterDoc(updated as unknown as Record<string, unknown>),
      closureSummary: summary,
    };
  }

  async adjustOpenRegisterBalanceInTransaction(
    deltaCents: number,
    cashierId: string,
    branch = 'LOCALES',
    session?: ClientSession,
    companyId?: string | null,
  ): Promise<void> {
    if (!this.connection.db || deltaCents === 0) return;

    const registersCol = this.connection.db.collection(
      COLLECTION_NAMES.CASH_REGISTERS,
    );
    const branchUpper = branch.toUpperCase();
    const companyObjId = parseCompanyObjectId(companyId);
    const tenantFilter = companyObjId ? { companyId: companyObjId } : {};
    const update = {
      $inc: { currentBalanceCents: deltaCents },
      $set: { updatedAt: new Date() },
    };
    const options = { sort: { openedAt: -1 as const }, session };

    if (Types.ObjectId.isValid(cashierId)) {
      const updatedOwn = await registersCol.findOneAndUpdate(
        {
          ...tenantFilter,
          branch: branchUpper,
          userId: new Types.ObjectId(cashierId),
          boxType: 'Ventas Sucursal',
          status: 'ABIERTA',
        },
        update,
        options,
      );
      if (updatedOwn) return;
    }

    await registersCol.findOneAndUpdate(
      {
        ...tenantFilter,
        branch: branchUpper,
        boxType: 'Ventas Sucursal',
        status: 'ABIERTA',
      },
      update,
      options,
    );
  }
}
