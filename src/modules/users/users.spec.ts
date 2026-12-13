import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { BranchName, UserRole } from '../../common/enums/role.enum';
import { UsersService } from './users.service';

const testCompanyId = new Types.ObjectId();
const adminRequester = {
  sub: new Types.ObjectId().toString(),
  email: 'admin@empresa.com',
  fullName: 'Admin',
  role: UserRole.ADMIN,
  branch: BranchName.LOCALES,
  companyId: testCompanyId.toString(),
};

describe('Users Module (UsersService)', () => {
  let usersService: UsersService;
  let mockUserModel: any;

  beforeEach(() => {
    mockUserModel = {
      findOne: jest.fn(),
      findById: jest.fn(),
      findByIdAndUpdate: jest.fn(),
      findByIdAndDelete: jest.fn(),
      findOneAndUpdate: jest.fn(),
      findOneAndDelete: jest.fn(),
      find: jest.fn(),
      create: jest.fn(),
    };
    const mockConnection = {
      db: {
        collection: jest.fn(() => ({
          findOne: jest.fn(({ _id }) => ({
            _id,
            name: 'Empresa de prueba',
            status: 'ACTIVE',
          })),
        })),
      },
    };
    usersService = new UsersService(mockUserModel, mockConnection as never);
  });

  describe('Creación de Usuarios', () => {
    it('debe impedir que un rol ADMIN o CASHIER cree usuarios con rol ADMIN (solo MASTER)', async () => {
      await expect(
        usersService.create(
          {
            email: 'nuevo.admin@justimobile.com',
            fullName: 'Nuevo Admin',
            role: UserRole.ADMIN,
            password: 'Password123!',
            branch: BranchName.LOCALES,
          },
          adminRequester,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('debe rechazar la creación si el correo ya existe en la base de datos', async () => {
      mockUserModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(), email: 'cajero@justimobile.com' }),
      });

      await expect(
        usersService.create(
          {
            email: 'cajero@justimobile.com',
            fullName: 'Cajero Existente',
            role: UserRole.CASHIER,
            password: 'Password123!',
            branch: BranchName.LOCALES,
          },
          adminRequester,
        ),
      ).rejects.toThrow(ConflictException);
    });

    it('debe crear un usuario CASHIER exitosamente con sucursal por defecto LOCALES', async () => {
      mockUserModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });

      const fakeUser = {
        _id: new Types.ObjectId(),
        email: 'daniel@justimobile.com',
        fullName: 'Daniel Cajero',
        role: UserRole.CASHIER,
        branch: BranchName.LOCALES,
        isActive: true,
        createdAt: new Date(),
      };

      mockUserModel.create.mockResolvedValue(fakeUser);

      const result = await usersService.create(
        {
          email: 'daniel@justimobile.com',
          fullName: 'Daniel Cajero',
          role: UserRole.CASHIER,
          password: 'Password123!',
          branch: BranchName.LOCALES,
        },
        { ...adminRequester, role: UserRole.MASTER },
      );

      expect(result.email).toBe('daniel@justimobile.com');
      expect(result.branch).toBe(BranchName.LOCALES);
      expect(result.role).toBe(UserRole.CASHIER);
    });

    it('debe vincular automáticamente el usuario a la empresa del administrador cuando un ADMIN crea un operador', async () => {
      mockUserModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });

      const companyId = new Types.ObjectId();
      const adminActor = {
        sub: new Types.ObjectId().toString(),
        email: 'admin@empresa.com',
        fullName: 'Admin Sucursal',
        role: UserRole.ADMIN,
        companyId: companyId.toString(),
        companyName: 'UltraTech Carreras',
      };

      const fakeUser = {
        _id: new Types.ObjectId(),
        email: 'vendedor@empresa.com',
        fullName: 'Vendedor 1',
        role: UserRole.CRM,
        branch: BranchName.CARRERAS,
        companyId,
        companyName: 'UltraTech Carreras',
        isActive: true,
        createdAt: new Date(),
      };

      mockUserModel.create.mockResolvedValue(fakeUser);

      const result = await usersService.create(
        {
          email: 'vendedor@empresa.com',
          fullName: 'Vendedor 1',
          role: UserRole.CRM,
          password: 'Password123!',
          branch: BranchName.CARRERAS,
        },
        adminActor,
      );

      // La empresa queda vinculada en la base de datos automáticamente
      expect(mockUserModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId,
          companyName: 'UltraTech Carreras',
        }),
      );
      // Pero para el ADMIN la respuesta oculta la empresa (solo visible por MASTER)
      expect(result.companyId).toBeNull();
      expect(result.companyName).toBeNull();
    });
  });

  describe('Asignación de Sucursal', () => {
    it('debe lanzar NotFoundException si el ID de usuario es inválido', async () => {
      await expect(
        usersService.assignBranch('id-invalido', BranchName.CARRERAS, UserRole.ADMIN),
      ).rejects.toThrow(NotFoundException);
    });

    it('debe permitir a un ADMIN cambiar la sucursal de un CASHIER', async () => {
      const validId = new Types.ObjectId().toString();
      mockUserModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: validId,
          role: UserRole.CASHIER,
          branch: BranchName.LOCALES,
          companyId: testCompanyId,
        }),
      });

      mockUserModel.findOneAndUpdate.mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: validId,
            fullName: 'Daniel',
            email: 'daniel@justi.com',
            role: UserRole.CASHIER,
            branch: BranchName.CARRERAS,
            companyId: testCompanyId,
          }),
        }),
      });

      const updated = await usersService.assignBranch(validId, BranchName.CARRERAS, adminRequester);
      expect(updated.branch).toBe(BranchName.CARRERAS);
    });
  });

  describe('Listado de Usuarios y Ocultamiento de Credenciales', () => {
    it('debe listar solo CRM y CASHIER para un ADMIN, excluyendo hashes de contraseñas', async () => {
      const usersInDb = [
        { _id: new Types.ObjectId(), fullName: 'Master User', role: UserRole.MASTER, branch: BranchName.LOCALES },
        { _id: new Types.ObjectId(), fullName: 'Admin User', role: UserRole.ADMIN, branch: BranchName.LOCALES },
        { _id: new Types.ObjectId(), fullName: 'Cajero 1', role: UserRole.CASHIER, branch: BranchName.LOCALES },
        { _id: new Types.ObjectId(), fullName: 'CRM 1', role: UserRole.CRM, branch: BranchName.CARRERAS },
      ];

      mockUserModel.find.mockReturnValue({
        select: jest.fn().mockReturnValue({
          sort: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue(usersInDb),
          }),
        }),
      });

      const listForAdmin = await usersService.findAll(adminRequester);
      expect(listForAdmin).toHaveLength(2);
      expect(listForAdmin.map((u) => u.role)).toEqual([UserRole.CASHIER, UserRole.CRM]);
    });

    it('debe ocultar la empresa asociada (companyId y companyName en null) cuando consulta un ADMIN', async () => {
      const companyId = new Types.ObjectId();
      const usersInDb = [
        {
          _id: new Types.ObjectId(),
          fullName: 'Cajero 1',
          role: UserRole.CASHIER,
          branch: BranchName.LOCALES,
          companyId,
          companyName: 'UltraTech Carreras',
        },
      ];

      mockUserModel.find.mockReturnValue({
        select: jest.fn().mockReturnValue({
          sort: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue(usersInDb),
          }),
        }),
      });

      const listForAdmin = await usersService.findAll(adminRequester);
      expect(listForAdmin).toHaveLength(1);
      expect(listForAdmin[0].companyId).toBeNull();
      expect(listForAdmin[0].companyName).toBeNull();
    });

    it('debe permitir ver la empresa asociada cuando consulta el usuario MASTER', async () => {
      const companyId = new Types.ObjectId();
      const usersInDb = [
        {
          _id: new Types.ObjectId(),
          fullName: 'Cajero 1',
          role: UserRole.CASHIER,
          branch: BranchName.LOCALES,
          companyId,
          companyName: 'UltraTech Carreras',
        },
      ];

      mockUserModel.find.mockReturnValue({
        select: jest.fn().mockReturnValue({
          sort: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue(usersInDb),
          }),
        }),
      });

      const listForMaster = await usersService.findAll(UserRole.MASTER);
      expect(listForMaster).toHaveLength(1);
      expect(listForMaster[0].companyId).toBe(companyId.toString());
      expect(listForMaster[0].companyName).toBe('UltraTech Carreras');
    });
  });

  describe('Aislamiento de sucursales, baja lógica y restablecimiento de clave', () => {
    it('debe impedir que un ADMIN asigne sucursal a un operador de otra empresa', async () => {
      const targetUserId = new Types.ObjectId().toString();
      const companyA = new Types.ObjectId().toString();
      const companyB = new Types.ObjectId().toString();

      mockUserModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: new Types.ObjectId(targetUserId),
          role: UserRole.CASHIER,
          companyId: new Types.ObjectId(companyB),
        }),
      });

      await expect(
        usersService.assignBranch(targetUserId, BranchName.CARRERAS, {
          sub: new Types.ObjectId().toString(),
          email: 'admin@empresa-a.com',
          fullName: 'Admin A',
          role: UserRole.ADMIN,
          branch: BranchName.LOCALES,
          companyId: companyA,
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(mockUserModel.findOne).toHaveBeenCalledWith({
        _id: new Types.ObjectId(targetUserId),
        companyId: new Types.ObjectId(companyA),
      });
    });

    it('debe impedir desactivar el propio usuario y revocar refreshTokenHash al dar de baja', async () => {
      const adminId = new Types.ObjectId().toString();
      const targetId = new Types.ObjectId().toString();
      const companyId = new Types.ObjectId().toString();

      const adminRequester = {
        sub: adminId,
        email: 'admin@empresa.com',
        fullName: 'Admin',
        role: UserRole.ADMIN,
        branch: BranchName.LOCALES,
        companyId,
      };

      await expect(
        usersService.updateStatus(adminId, false, adminRequester),
      ).rejects.toThrow(BadRequestException);

      mockUserModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: new Types.ObjectId(targetId),
          role: UserRole.CASHIER,
          companyId: new Types.ObjectId(companyId),
        }),
      });
      mockUserModel.findOneAndUpdate.mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: new Types.ObjectId(targetId),
            email: 'cajero@empresa.com',
            fullName: 'Cajero',
            role: UserRole.CASHIER,
            branch: BranchName.LOCALES,
            isActive: false,
            createdAt: new Date(),
          }),
        }),
      });

      const updated = await usersService.updateStatus(
        targetId,
        false,
        adminRequester,
      );
      expect(updated.isActive).toBe(false);
      expect(mockUserModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: new Types.ObjectId(targetId), companyId: new Types.ObjectId(companyId) },
        { $set: { isActive: false, refreshTokenHash: null } },
        { returnDocument: 'after' },
      );
    });

    it('debe hashear la nueva clave y revocar sesiones activas en resetPassword', async () => {
      const targetId = new Types.ObjectId().toString();
      const companyId = new Types.ObjectId().toString();

      mockUserModel.findOne.mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          _id: new Types.ObjectId(targetId),
          role: UserRole.CASHIER,
          companyId: new Types.ObjectId(companyId),
        }),
      });
      mockUserModel.findOneAndUpdate.mockReturnValue({
        exec: jest.fn().mockResolvedValue(undefined),
      });

      const result = await usersService.resetPassword(
        targetId,
        'NuevaClaveSegura123',
        {
          sub: new Types.ObjectId().toString(),
          email: 'admin@empresa.com',
          fullName: 'Admin',
          role: UserRole.ADMIN,
          branch: BranchName.LOCALES,
          companyId,
        },
      );

      expect(result.updated).toBe(true);
      expect(mockUserModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: new Types.ObjectId(targetId), companyId: new Types.ObjectId(companyId) },
        {
          $set: {
            passwordHash: expect.any(String),
            refreshTokenHash: null,
          },
        },
      );
    });

    describe('Eliminación de Operadores (delete)', () => {
      it('debe permitir al usuario MASTER eliminar un operador CASHIER o CRM', async () => {
        const targetId = new Types.ObjectId().toString();
        const masterSub = new Types.ObjectId().toString();

        mockUserModel.findOne.mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: new Types.ObjectId(targetId),
            email: 'cajero.eliminar@justimobile.com',
            fullName: 'Cajero Eliminar',
            role: UserRole.CASHIER,
            companyId: new Types.ObjectId(),
          }),
        });
        mockUserModel.findOneAndDelete.mockReturnValue({
          exec: jest.fn().mockResolvedValue(undefined),
        });

        const result = await usersService.delete(targetId, {
          sub: masterSub,
          email: 'master@justimobile.com',
          fullName: 'Master Owner',
          role: UserRole.MASTER,
          branch: BranchName.LOCALES,
          companyId: null,
        });

        expect(result.deleted).toBe(true);
        expect(result.id).toBe(targetId);
        expect(mockUserModel.findOneAndDelete).toHaveBeenCalledWith({
          _id: new Types.ObjectId(targetId),
        });
      });

      it('debe impedir que un usuario se elimine a sí mismo', async () => {
        const masterSub = new Types.ObjectId().toString();

        await expect(
          usersService.delete(masterSub, {
            sub: masterSub,
            email: 'master@justimobile.com',
            fullName: 'Master Owner',
            role: UserRole.MASTER,
            branch: BranchName.LOCALES,
            companyId: null,
          }),
        ).rejects.toThrow(BadRequestException);
      });

      it('debe impedir que se elimine a un usuario con rol MASTER', async () => {
        const targetId = new Types.ObjectId().toString();
        const otherMasterSub = new Types.ObjectId().toString();

        mockUserModel.findOne.mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: new Types.ObjectId(targetId),
            email: 'master2@justimobile.com',
            role: UserRole.MASTER,
          }),
        });

        await expect(
          usersService.delete(targetId, {
            sub: otherMasterSub,
            email: 'master1@justimobile.com',
            fullName: 'Master 1',
            role: UserRole.MASTER,
            branch: BranchName.LOCALES,
            companyId: null,
          }),
        ).rejects.toThrow(BadRequestException);
      });

      it('debe impedir que un ADMIN elimine a otro ADMIN o a un operador de otra empresa', async () => {
        const targetId = new Types.ObjectId().toString();
        const companyA = new Types.ObjectId().toString();
        const companyB = new Types.ObjectId().toString();

        mockUserModel.findOne.mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            _id: new Types.ObjectId(targetId),
            email: 'cajero@otra.com',
            role: UserRole.CASHIER,
            companyId: new Types.ObjectId(companyB),
          }),
        });

        await expect(
          usersService.delete(targetId, {
            sub: new Types.ObjectId().toString(),
            email: 'admin@mia.com',
            fullName: 'Admin Mia',
            role: UserRole.ADMIN,
            branch: BranchName.LOCALES,
            companyId: companyA,
          }),
        ).rejects.toThrow(ForbiddenException);
      });
    });
  });
});
