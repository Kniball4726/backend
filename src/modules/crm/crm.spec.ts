import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { Types } from 'mongoose';
import { CrmService } from './crm.service';

describe('CRM Module (CrmService)', () => {
  let crmService: CrmService;
  let mockCustomerModel: any;
  let mockMasterService: any;

  beforeEach(() => {
    mockCustomerModel = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn(),
    };
    mockMasterService = {
      getSettings: jest.fn().mockResolvedValue({
        maxCrmDiscountPercentage: 30,
        maintenanceMode: { crmPaused: false },
      }),
      dispatchWebhookEvent: jest.fn().mockResolvedValue(undefined),
    };
    crmService = new CrmService(mockCustomerModel, mockMasterService);
  });

  describe('Validación de Descuentos y Reglas Master', () => {
    it('debe rechazar un descuento si supera el tope configurado por MASTER (ej. 35% > 30%)', async () => {
      await expect(
        crmService.registerCustomerWithDiscount(
          {
            email: 'cliente@ejemplo.com',
            fullName: 'Cliente VIP',
            discountPercentage: 35,
          },
          new Types.ObjectId().toString(),
          'LOCALES',
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('debe rechazar la operación si el módulo CRM está pausado en mantenimiento por MASTER', async () => {
      mockMasterService.getSettings.mockResolvedValueOnce({
        maxCrmDiscountPercentage: 30,
        maintenanceMode: {
          crmPaused: true,
          reason: 'Mantenimiento preventivo de bases de datos',
        },
      });

      await expect(
        crmService.registerCustomerWithDiscount(
          {
            email: 'cliente@ejemplo.com',
            fullName: 'Cliente VIP',
            discountPercentage: 15,
          },
          new Types.ObjectId().toString(),
          'LOCALES',
        ),
      ).rejects.toThrow(ServiceUnavailableException);
    });

    it('debe registrar o actualizar exitosamente un cliente con sucursal y descuento válido', async () => {
      const customerDoc = {
        email: 'cliente@ejemplo.com',
        fullName: 'Cliente VIP',
        branch: 'LOCALES',
        activeDiscount: { isAvailable: false, percentage: 0 },
        discountHistory: [],
        save: jest.fn().mockResolvedValue(true),
        toObject: function () {
          return {
            _id: new Types.ObjectId(),
            email: this.email,
            fullName: this.fullName,
            branch: this.branch,
            activeDiscount: this.activeDiscount,
          };
        },
      };

      mockCustomerModel.findOne.mockReturnValue({
        exec: jest.fn().mockResolvedValue(customerDoc),
      });

      const res = await crmService.registerCustomerWithDiscount(
        {
          email: 'cliente@ejemplo.com',
          fullName: 'Cliente VIP',
          discountPercentage: 20,
        },
        new Types.ObjectId().toString(),
        'LOCALES',
      );

      expect(res.branch).toBe('LOCALES');
      expect(customerDoc.activeDiscount.percentage).toBe(20);
      expect(customerDoc.activeDiscount.isAvailable).toBe(true);
      expect(customerDoc.save).toHaveBeenCalled();
    });
  });

  describe('Datos Fiscales de Clientes (DNI / CUIT / Condición IVA)', () => {
    it('debe persistir dni, taxId e ivaCondition al crear un cliente nuevo', async () => {
      mockCustomerModel.findOne.mockReturnValue({
        exec: jest.fn().mockResolvedValue(null),
      });
      mockCustomerModel.create.mockImplementation(async (doc: any) => ({
        toObject: () => ({ _id: new Types.ObjectId(), ...doc }),
      }));

      const res = await crmService.registerCustomerWithDiscount(
        {
          email: 'facturacion@empresa.com',
          fullName: 'Empresa Test SA',
          discountPercentage: 10,
          dni: '35123456',
          taxId: '30-71234567-8',
          ivaCondition: 'RESPONSABLE_INSCRIPTO',
        },
        new Types.ObjectId().toString(),
        'LOCALES',
      );

      expect(mockCustomerModel.create).toHaveBeenCalledWith(
        expect.objectContaining({
          dni: '35123456',
          taxId: '30-71234567-8',
          ivaCondition: 'RESPONSABLE_INSCRIPTO',
        }),
      );
      expect(res.taxId).toBe('30-71234567-8');
      expect(res.ivaCondition).toBe('RESPONSABLE_INSCRIPTO');
    });

    it('debe actualizar dni, taxId e ivaCondition al asignar descuento', async () => {
      const customerId = new Types.ObjectId().toString();
      const customerDoc = {
        _id: customerId,
        email: 'mono@ejemplo.com',
        fullName: 'Monotributista Test',
        dni: null as string | null,
        taxId: null as string | null,
        ivaCondition: 'CONSUMIDOR_FINAL',
        activeDiscount: { isAvailable: false, percentage: 0 },
        discountHistory: [],
        save: jest.fn().mockResolvedValue(true),
        toObject: function () {
          return {
            _id: this._id,
            email: this.email,
            fullName: this.fullName,
            dni: this.dni,
            taxId: this.taxId,
            ivaCondition: this.ivaCondition,
            activeDiscount: this.activeDiscount,
          };
        },
      };

      mockCustomerModel.findById = jest.fn().mockReturnValue({
        exec: jest.fn().mockResolvedValue(customerDoc),
      });

      const res = await crmService.assignDiscount(
        customerId,
        {
          discountPercentage: 15,
          dni: '30111222',
          taxId: '20301112229',
          ivaCondition: 'MONOTRIBUTO',
        },
        new Types.ObjectId().toString(),
      );

      expect(customerDoc.dni).toBe('30111222');
      expect(customerDoc.taxId).toBe('20301112229');
      expect(customerDoc.ivaCondition).toBe('MONOTRIBUTO');
      expect(customerDoc.save).toHaveBeenCalled();
      expect(res.ivaCondition).toBe('MONOTRIBUTO');
    });

    it('debe incluir dni y taxId en el filtro $or de searchForPos', async () => {
      const limitMock = { lean: jest.fn().mockResolvedValue([]) };
      const sortMock = {
        skip: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnValue(limitMock),
      };
      mockCustomerModel.find.mockReturnValue({
        sort: jest.fn().mockReturnValue(sortMock),
      });

      await crmService.searchForPos('30-71234567-8');

      expect(mockCustomerModel.find).toHaveBeenCalledWith(
        expect.objectContaining({
          isActive: true,
          $or: expect.arrayContaining([
            { fullName: expect.any(RegExp) },
            { email: expect.any(RegExp) },
            { dni: expect.any(RegExp) },
            { taxId: expect.any(RegExp) },
          ]),
        }),
      );
    });

    it('debe permitir modificar los datos de un cliente existente', async () => {
      const customerId = new Types.ObjectId().toString();
      const customerDoc = {
        _id: customerId,
        fullName: 'Juan Pérez',
        email: 'juan@test.com',
        dni: '12345678',
        taxId: null,
        ivaCondition: 'CONSUMIDOR_FINAL',
        branch: 'LOCALES',
        activeDiscount: { isAvailable: false, percentage: 0 },
        discountHistory: [],
        save: jest.fn().mockResolvedValue(true),
        toObject: function () {
          return { ...this };
        },
      };

      mockCustomerModel.findById = jest.fn().mockReturnValue({
        exec: jest.fn().mockResolvedValue(customerDoc),
      });

      const updated = await crmService.updateCustomer(
        customerId,
        {
          fullName: 'Juan Modificado',
          email: 'juanmod@test.com',
          discountPercentage: 20,
        },
        new Types.ObjectId().toString(),
      );

      expect(customerDoc.fullName).toBe('Juan Modificado');
      expect(customerDoc.email).toBe('juanmod@test.com');
      expect(customerDoc.save).toHaveBeenCalled();
      expect(updated.fullName).toBe('Juan Modificado');
    });

    it('debe realizar soft delete (isActive = false) al eliminar un cliente', async () => {
      const customerId = new Types.ObjectId().toString();
      const customerDoc = {
        _id: customerId,
        fullName: 'Cliente A Eliminar',
        isActive: true,
        save: jest.fn().mockResolvedValue(true),
      };

      mockCustomerModel.findById = jest.fn().mockReturnValue({
        exec: jest.fn().mockResolvedValue(customerDoc),
      });

      const result = await crmService.deleteCustomer(
        customerId,
        new Types.ObjectId().toString(),
      );

      expect(customerDoc.isActive).toBe(false);
      expect(customerDoc.save).toHaveBeenCalled();
      expect(result.success).toBe(true);
      expect(result.message).toContain('eliminado correctamente');
    });
  });
});
