import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Types } from 'mongoose';
import { UserRole } from '../enums/role.enum';
import {
  assertCompanyIsActive,
  assertSameTenant,
  invalidateCompanyStatusCache,
  resolveScopedCompanyId,
} from './tenant.helper';

describe('Tenant helper fail-closed behavior', () => {
  afterEach(() => invalidateCompanyStatusCache());

  it('requires an authenticated tenant for non-MASTER scoped requests', () => {
    expect(() => resolveScopedCompanyId()).toThrow(ForbiddenException);
    expect(() =>
      resolveScopedCompanyId({
        sub: new Types.ObjectId().toString(),
        email: 'admin@example.com',
        fullName: 'Admin',
        role: UserRole.ADMIN,
        companyId: null,
      }),
    ).toThrow(ForbiddenException);
  });

  it('rejects a requested tenant that differs from the authenticated tenant', () => {
    const companyA = new Types.ObjectId();
    const companyB = new Types.ObjectId();
    expect(() =>
      resolveScopedCompanyId({
        sub: new Types.ObjectId().toString(),
        email: 'admin@example.com',
        fullName: 'Admin',
        role: UserRole.ADMIN,
        companyId: companyA.toString(),
      }, companyB.toString()),
    ).toThrow(ForbiddenException);
  });

  it('rejects resources without a tenant instead of treating them as shared', () => {
    expect(() =>
      assertSameTenant(null, {
        sub: new Types.ObjectId().toString(),
        email: 'admin@example.com',
        fullName: 'Admin',
        role: UserRole.ADMIN,
        companyId: new Types.ObjectId().toString(),
      }),
    ).toThrow(ForbiddenException);
  });

  it('requires a valid company status lookup and never treats lookup failure as active', async () => {
    const companyId = new Types.ObjectId().toString();
    await expect(assertCompanyIsActive(undefined, companyId)).rejects.toThrow(
      ServiceUnavailableException,
    );
    await expect(
      assertCompanyIsActive(
        {
          collection: () => ({
            findOne: jest.fn().mockResolvedValue(null),
          }),
        },
        companyId,
      ),
    ).rejects.toThrow(ForbiddenException);
  });
});
