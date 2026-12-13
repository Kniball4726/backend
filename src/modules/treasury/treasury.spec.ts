import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';
import { BranchName, UserRole } from '../../common/enums/role.enum';
import { TreasuryService } from './treasury.service';

const defaultCompanyId = new Types.ObjectId();

describe('Treasury Module (TreasuryService)', () => {
  let treasuryService: TreasuryService;
  let mockRegistersCol: any;
  let mockOperationsCol: any;
  let mockSalesCol: any;

  beforeEach(() => {
    mockRegistersCol = {
      find: jest.fn(),
      findOne: jest.fn(),
      findOneAndUpdate: jest.fn(),
      insertOne: jest.fn(),
      aggregate: jest.fn(),
    };
    mockOperationsCol = {
      find: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue([]) }),
      findOne: jest.fn(),
      insertOne: jest.fn(),
    };
    mockSalesCol = {
      find: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue([]) }),
    };

    const mockDb = {
      collection: jest.fn().mockImplementation((name: string) => {
        if (name === 'cash_registers') return mockRegistersCol;
        if (name === 'cash_operations') return mockOperationsCol;
        if (name === 'sales') return mockSalesCol;
        return mockRegistersCol;
      }),
    };

    const mockConnection = { db: mockDb };
    treasuryService = new TreasuryService(mockConnection as any);
  });

  describe('Apertura de Cajas (openRegister)', () => {
    it('debe rechazar la apertura de caja si el cajero ya tiene una caja abierta en su sucursal', async () => {
      const cashierSub = new Types.ObjectId().toString();
      const user = {
        sub: cashierSub,
        email: 'cajero@justimobile.com',
        fullName: 'Daniel Cajero',
        role: UserRole.CASHIER,
        branch: BranchName.LOCALES,
        companyId: defaultCompanyId.toString(),
      };

      // Sin caja consolidada abierta
      mockRegistersCol.findOne.mockResolvedValueOnce(null);
      // Pero YA tiene su propia caja abierta
      mockRegistersCol.findOne.mockResolvedValueOnce({
        _id: new Types.ObjectId(),
        companyId: defaultCompanyId,
        userId: new Types.ObjectId(cashierSub),
        status: 'ABIERTA',
        boxType: 'Ventas Sucursal',
      });

      await expect(
        treasuryService.openRegister(
          {
            boxType: 'Ventas Sucursal',
            branch: BranchName.LOCALES,
            observations: 'Intento de abrir segunda caja',
          },
          user,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('debe permitir la apertura de caja a otro vendedor si el primer vendedor ya tiene una caja abierta', async () => {
      const sellerBId = new Types.ObjectId();
      const sellerB = {
        sub: sellerBId.toString(),
        email: 'vendedorb@justimobile.com',
        fullName: 'Vendedor B',
        role: UserRole.CASHIER,
        branch: BranchName.LOCALES,
        companyId: defaultCompanyId.toString(),
      };

      mockRegistersCol.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      mockRegistersCol.insertOne.mockResolvedValueOnce({ acknowledged: true });

      const reg = await treasuryService.openRegister(
        {
          boxType: 'Ventas Sucursal',
          branch: BranchName.LOCALES,
          observations: 'Turno Vendedor B',
        },
        sellerB,
      );

      expect(reg).toBeDefined();
      expect(reg.userFullName).toBe('Vendedor B');
      expect(reg.status).toBe('ABIERTA');
    });

    it('debe impedir abrir una Caja Consolidada si todavía existen cajas abiertas en la sucursal', async () => {
      const adminUser = {
        sub: new Types.ObjectId().toString(),
        email: 'admin@justimobile.com',
        fullName: 'Admin',
        role: UserRole.ADMIN,
        branch: BranchName.LOCALES,
        companyId: defaultCompanyId.toString(),
      };

      // findOne devuelve una caja abierta existente
      mockRegistersCol.findOne.mockResolvedValueOnce({
        _id: new Types.ObjectId(),
        companyId: defaultCompanyId,
        status: 'ABIERTA',
        branch: BranchName.LOCALES,
      });

      await expect(
        treasuryService.openRegister(
          {
            boxType: 'Caja Consolidada',
            branch: BranchName.LOCALES,
            observations: 'Cierre consolidado',
          },
          adminUser,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('debe abrir una caja de Ventas Sucursal con saldo 0 correctamente', async () => {
      const cashierSub = new Types.ObjectId().toString();
      const user = {
        sub: cashierSub,
        email: 'cajero@justimobile.com',
        fullName: 'Daniel Cajero',
        role: UserRole.CASHIER,
        branch: BranchName.LOCALES,
        companyId: defaultCompanyId.toString(),
      };

      mockRegistersCol.findOne.mockResolvedValue(null);
      mockRegistersCol.insertOne.mockResolvedValue({ acknowledged: true });

      const reg = await treasuryService.openRegister(
        {
          boxType: 'Ventas Sucursal',
          branch: BranchName.LOCALES,
          observations: 'Turno Mañana',
        },
        user,
      );

      expect(reg.boxType).toBe('Ventas Sucursal');
      expect(reg.status).toBe('ABIERTA');
      expect(reg.branch).toBe(BranchName.LOCALES);
      expect(reg.initialBalance).toBe(0);
    });
  });

  describe('Cierre de Cajas (closeRegister)', () => {
    it('debe impedir que un cajero cierre la caja de otro vendedor', async () => {
      const cashier1Sub = new Types.ObjectId().toString();
      const cashier2Sub = new Types.ObjectId().toString();
      const regId = new Types.ObjectId().toString();

      const user = {
        sub: cashier1Sub,
        email: 'cajero1@justimobile.com',
        fullName: 'Cajero 1',
        role: UserRole.CASHIER,
        branch: BranchName.LOCALES,
        companyId: defaultCompanyId.toString(),
      };

      // La caja pertenece al cajero 2
      mockRegistersCol.findOne.mockResolvedValueOnce({
        _id: new Types.ObjectId(regId),
        companyId: defaultCompanyId,
        userId: new Types.ObjectId(cashier2Sub),
        status: 'ABIERTA',
        boxType: 'Ventas Sucursal',
      });

      await expect(treasuryService.closeRegister(regId, user)).rejects.toThrow(ForbiddenException);
    });

    it('debe permitir a un ADMIN cerrar cualquier caja abierta de la sucursal', async () => {
      const regId = new Types.ObjectId().toString();
      const adminUser = {
        sub: new Types.ObjectId().toString(),
        email: 'admin@justimobile.com',
        fullName: 'Admin',
        role: UserRole.ADMIN,
        branch: BranchName.LOCALES,
        companyId: defaultCompanyId.toString(),
      };

      const now = new Date();
      mockRegistersCol.findOne.mockResolvedValueOnce({
        _id: new Types.ObjectId(regId),
        companyId: defaultCompanyId,
        userId: new Types.ObjectId(),
        status: 'ABIERTA',
        openedAt: now,
      });

      mockRegistersCol.findOneAndUpdate.mockResolvedValueOnce({
        _id: new Types.ObjectId(regId),
        status: 'CERRADA',
        openedAt: now,
        closedAt: now,
      });

      const closed = await treasuryService.closeRegister(regId, adminUser);
      expect(closed.status).toBe('CERRADA');
    });

    it('debe calcular el resumen de totales por forma de pago al consultar o cerrar la caja', async () => {
      const regId = new Types.ObjectId().toString();
      const cashierSub = new Types.ObjectId().toString();
      const user = {
        sub: cashierSub,
        email: 'cajero@justimobile.com',
        fullName: 'Daniel Cajero',
        role: UserRole.CASHIER,
        branch: BranchName.LOCALES,
        companyId: defaultCompanyId.toString(),
      };

      const now = new Date();
      mockRegistersCol.findOne.mockResolvedValueOnce({
        _id: new Types.ObjectId(regId),
        companyId: defaultCompanyId,
        userId: new Types.ObjectId(cashierSub),
        userFullName: 'Daniel Cajero',
        branch: BranchName.LOCALES,
        boxType: 'Ventas Sucursal',
        status: 'ABIERTA',
        initialBalanceCents: 5000,
        openedAt: now,
      });

      // Ventas simuladas con diferentes métodos de pago
      mockSalesCol.find.mockReturnValueOnce({
        toArray: jest.fn().mockResolvedValue([
          {
            totalCents: 10000,
            payments: [{ method: 'CASH', amountCents: 10000, reference: '' }],
          },
          {
            totalCents: 15000,
            payments: [{ method: 'CARD', amountCents: 15000, reference: 'VISA 1234' }],
          },
          {
            totalCents: 8000,
            payments: [{ method: 'TRANSFER', amountCents: 8000, reference: 'QR MERCADO PAGO #999' }],
          },
          {
            totalCents: 4500,
            payments: [{ method: 'TRANSFER', amountCents: 4500, reference: 'QR SPORT CLUB #444' }],
          },
          {
            totalCents: 2000,
            payments: [{ method: 'CASH', amountCents: 2000, reference: 'CANJE PRODUCTO' }],
          },
        ]),
      });

      const summary = await treasuryService.getRegisterSummary(regId, user, 150);

      expect(summary.totalSalesCount).toBe(5);
      expect(summary.totalSalesCents).toBe(39500);
      expect(summary.totalsByMethod.cashCents).toBe(10000);
      expect(summary.totalsByMethod.cardCents).toBe(15000);
      expect(summary.totalsByMethod.qrMpCents).toBe(8000);
      expect(summary.totalsByMethod.qrScCents).toBe(4500);
      expect(summary.totalsByMethod.canjesCents).toBe(2000);
      expect(summary.initialBalanceCents).toBe(5000);
      expect(summary.expectedCashCents).toBe(15000); // 5000 inicial + 10000 efectivo
      expect(summary.declaredCashCents).toBe(15000); // 150 * 100
      expect(summary.differenceCents).toBe(0);
    });
  });

  describe('Aislamiento multi-tenant en apertura de cajas', () => {
    it('debe incluir companyId al verificar Caja Consolidada y cajas abiertas en openRegister', async () => {
      const companyId = new Types.ObjectId().toString();
      const userId = new Types.ObjectId().toString();

      mockRegistersCol.findOne
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      mockRegistersCol.insertOne.mockResolvedValueOnce({
        insertedId: new Types.ObjectId(),
      });

      const created = await treasuryService.openRegister(
        {
          boxType: 'Ventas Sucursal',
          branch: BranchName.LOCALES,
          observations: '',
        },
        {
          sub: userId,
          email: 'cajero.tenant@justimobile.com',
          fullName: 'Cajero Tenant',
          role: UserRole.CASHIER,
          branch: BranchName.LOCALES,
          companyId,
        },
      );

      expect(created.boxType).toBe('Ventas Sucursal');
      expect(mockRegistersCol.findOne).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          companyId: expect.any(Types.ObjectId),
          branch: BranchName.LOCALES,
          boxType: 'Caja Consolidada',
          status: 'ABIERTA',
        }),
      );
      expect(mockRegistersCol.findOne).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          companyId: expect.any(Types.ObjectId),
          userId: expect.any(Types.ObjectId),
          boxType: 'Ventas Sucursal',
          status: 'ABIERTA',
        }),
      );
    });

    it('createOperation debe rechazar registerId de otra empresa y filtrar caja abierta por companyId', async () => {
      const companyA = new Types.ObjectId().toString();
      const companyB = new Types.ObjectId();
      const registerId = new Types.ObjectId().toString();
      const adminA = {
        sub: new Types.ObjectId().toString(),
        email: 'admin@empresa-a.com',
        fullName: 'Admin A',
        role: UserRole.ADMIN,
        branch: BranchName.LOCALES,
        companyId: companyA,
      };

      mockRegistersCol.findOne.mockResolvedValueOnce({
        _id: new Types.ObjectId(registerId),
        companyId: companyB,
        userId: new Types.ObjectId(adminA.sub),
        status: 'ABIERTA',
      });

      await expect(
        treasuryService.createOperation(
          {
            type: 'INGRESO_EXTRAORDINARIO',
            branch: BranchName.LOCALES,
            amount: 500,
            detail: 'Prueba cruce',
            registerId,
          },
          adminA,
        ),
      ).rejects.toThrow(ForbiddenException);

      mockRegistersCol.findOne.mockResolvedValueOnce({
        _id: new Types.ObjectId(),
        companyId: new Types.ObjectId(companyA),
        userId: new Types.ObjectId(adminA.sub),
        status: 'ABIERTA',
        branch: BranchName.LOCALES,
      });
      mockRegistersCol.updateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
      mockOperationsCol.insertOne.mockResolvedValueOnce({ acknowledged: true });

      await treasuryService.createOperation(
        {
          type: 'INGRESO_EXTRAORDINARIO',
          branch: BranchName.LOCALES,
          amount: 100,
          detail: 'Fondo inicial',
        },
        adminA,
      );

      expect(mockRegistersCol.findOne).toHaveBeenLastCalledWith(
        expect.objectContaining({
          companyId: new Types.ObjectId(companyA),
          branch: BranchName.LOCALES,
          status: 'ABIERTA',
        }),
        expect.any(Object),
      );
    });

    it('listRegisters y listOperations deben aplicar filtros de fecha y paginación', async () => {
      const companyId = new Types.ObjectId().toString();
      const adminUser = {
        sub: new Types.ObjectId().toString(),
        email: 'admin@empresa.com',
        fullName: 'Admin',
        role: UserRole.ADMIN,
        branch: BranchName.LOCALES,
        companyId,
      };
      const toArray = jest.fn().mockResolvedValue([]);
      const limit = jest.fn().mockReturnValue({ toArray });
      const skip = jest.fn().mockReturnValue({ limit });
      const sort = jest.fn().mockReturnValue({ skip, limit });
      mockRegistersCol.find.mockReturnValue({ sort });
      mockOperationsCol.find.mockReturnValue({ sort });

      await treasuryService.listRegisters(adminUser, BranchName.LOCALES, undefined, undefined, {
        from: '2026-11-01T00:00:00.000Z',
        to: '2026-11-28T23:59:59.999Z',
        page: 2,
        limit: 25,
      });

      expect(mockRegistersCol.find).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId: new Types.ObjectId(companyId),
          branch: BranchName.LOCALES,
          openedAt: {
            $gte: new Date('2026-11-01T00:00:00.000Z'),
            $lte: new Date('2026-11-28T23:59:59.999Z'),
          },
        }),
      );
      expect(skip).toHaveBeenCalledWith(25);
      expect(limit).toHaveBeenCalledWith(25);

      await treasuryService.listOperations(adminUser, BranchName.LOCALES, 20, {
        from: '2026-11-10T00:00:00.000Z',
        page: 3,
      });
      expect(mockOperationsCol.find).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId: new Types.ObjectId(companyId),
          createdAt: { $gte: new Date('2026-11-10T00:00:00.000Z') },
        }),
      );
      expect(skip).toHaveBeenLastCalledWith(40);
      expect(limit).toHaveBeenLastCalledWith(20);
    });
  });
});
