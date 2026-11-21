import { Types } from 'mongoose';
import { UserRole } from '../../common/enums/role.enum';
import { AfipMasterService } from './services/afip-master.service';
import { ApiKeysService } from './services/api-keys.service';
import { MercadoPagoMasterService } from './services/mercadopago-master.service';
import { SettingsService } from './services/settings.service';

describe('Master Module (ApiKeysService & Security)', () => {
  let apiKeysService: ApiKeysService;
  let mockApiKeysCol: any;
  let mockAuditService: any;

  beforeEach(() => {
    mockApiKeysCol = {
      insertOne: jest.fn(),
      find: jest.fn(),
      findOneAndUpdate: jest.fn(),
    };

    const mockDb = {
      collection: jest.fn().mockReturnValue(mockApiKeysCol),
    };

    const mockConnection = { db: mockDb };
    mockAuditService = {
      recordAuditLog: jest.fn().mockResolvedValue(undefined),
    };

    apiKeysService = new ApiKeysService(mockConnection as any, mockAuditService);
  });

  describe('Generación de Claves API Externas (Zero-Knowledge Storage)', () => {
    it('debe generar una clave con prefijo jmk_live_, almacenar únicamente su hash SHA-256 y registrar auditoría', async () => {
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master User',
        role: UserRole.MASTER,
      };

      mockApiKeysCol.insertOne.mockResolvedValue({ acknowledged: true });

      const result = await apiKeysService.createApiKey(
        {
          name: 'Integración Ecommerce',
          scopes: ['sales:read'],
          expiresInDays: 30,
        },
        actor,
      );

      // Debe entregar la clave cruda solo una vez
      expect(result.apiKey).toMatch(/^jmk_live_[0-9a-f]{48}$/);
      expect(result.name).toBe('Integración Ecommerce');

      // Debe insertar en base de datos el hash, no la clave plana
      expect(mockApiKeysCol.insertOne).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Integración Ecommerce',
          keyHash: expect.any(String),
          isActive: true,
        }),
      );

      // Debe registrar evento en la bitácora inmutable de auditoría
      expect(mockAuditService.recordAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'API_KEY_CREATED',
          actor,
        }),
      );
    });

    it('debe revocar una clave API desactivándola y registrando auditoría', async () => {
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master User',
        role: UserRole.MASTER,
      };

      const keyId = new Types.ObjectId().toString();
      mockApiKeysCol.findOneAndUpdate.mockResolvedValue({
        _id: new Types.ObjectId(keyId),
        name: 'Clave Antigua',
        isActive: false,
      });

      const res = await apiKeysService.revokeApiKey(keyId, actor);
      expect(res.isActive).toBe(false);
      expect(mockAuditService.recordAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'API_KEY_REVOKED',
          actor,
        }),
      );
    });
  });

  describe('Administración de Mercado Pago Exclusiva de MASTER', () => {
    it('debe enmascarar los tokens de acceso con Zero-Knowledge y registrar auditoría de cambios', async () => {
      const mockSettingsCol = {
        findOne: jest.fn().mockResolvedValue({
          key: 'GLOBAL_CONFIG',
          mercadoPago: {
            isEnabled: true,
            isSandbox: false,
            publicKey: 'APP_USR-pub-test-1234',
            accessToken: 'APP_USR-9876543210-abcdef-1234',
            webhookSecret: 'whsec_secret_123',
            posId: 'SUCURSAL_LOCALES_1',
            userId: '12345678',
            updatedAt: new Date(),
          },
        }),
        updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
      };

      const mockDb = {
        collection: jest.fn().mockReturnValue(mockSettingsCol),
      };

      const mockConn = { db: mockDb };
      const { SettingsService } = await import('./services/settings.service');
      const { MercadoPagoMasterService } = await import(
        './services/mercadopago-master.service'
      );

      const settingsService = new SettingsService(mockConn as any, mockAuditService);
      const mpMasterService = new MercadoPagoMasterService(
        mockConn as any,
        settingsService,
        mockAuditService,
      );

      const settings = await mpMasterService.getSettings(true);
      expect(settings.isEnabled).toBe(true);
      expect(settings.hasAccessToken).toBe(true);
      expect(settings.accessTokenMasked).toContain('****');
      expect(settings.accessTokenMasked).not.toBe('APP_USR-9876543210-abcdef-1234');

      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master User',
        role: UserRole.MASTER,
      };

      // Si se envía el token con máscara, debe conservar el token original
      await mpMasterService.updateSettings(
        {
          isEnabled: true,
          isSandbox: false,
          accessToken: 'APP_USR-****-****-1234',
          posId: 'SUCURSAL_LOCALES_2',
        },
        actor,
      );

      expect(mockSettingsCol.updateOne).toHaveBeenCalledWith(
        { key: 'GLOBAL_CONFIG' },
        expect.objectContaining({
          $set: expect.objectContaining({
            mercadoPago: expect.objectContaining({
              accessToken: 'APP_USR-9876543210-abcdef-1234',
              posId: 'SUCURSAL_LOCALES_2',
            }),
          }),
        }),
        { upsert: true },
      );

      expect(mockAuditService.recordAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'MASTER_MERCADOPAGO_SETTINGS_UPDATED',
          actor,
        }),
      );
    });
  });

  describe('Facturación Electrónica AFIP / ARCA Exclusiva de MASTER', () => {
    let afipMasterService: AfipMasterService;
    let mockSettingsService: any;

    beforeEach(() => {
      mockSettingsService = {
        getSettings: jest.fn().mockResolvedValue({
          key: 'GLOBAL_CONFIG',
          afip: {
            isEnabled: true,
            isProduction: false,
            cuit: '20301234563',
            puntoVenta: 1,
            cert: '-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----',
            privateKey: '-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----',
            defaultConcepto: 1,
            defaultCbteTipo: 6,
            updatedAt: new Date(),
          },
        }),
      };

      const mockSettingsCol = {
        updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
      };

      const mockDb = {
        collection: jest.fn().mockReturnValue(mockSettingsCol),
      };

      const mockConn = { db: mockDb };

      afipMasterService = new AfipMasterService(
        mockConn as any,
        mockSettingsService,
        mockAuditService,
      );
    });

    it('debe validar algoritmo de CUIT argentino (módulo 11)', () => {
      expect(afipMasterService.validateCuit('20301234563')).toBe(true);
      expect(afipMasterService.validateCuit('20-30123456-3')).toBe(true);
      expect(afipMasterService.validateCuit('20301234569')).toBe(false); // Dígito verificador erróneo
      expect(afipMasterService.validateCuit('123')).toBe(false); // Longitud errónea
    });

    it('debe enmascarar la clave privada y certificado bajo política Zero-Knowledge al consultar getSettings', async () => {
      const res = await afipMasterService.getSettings(true);
      expect(res.isEnabled).toBe(true);
      expect(res.isProduction).toBe(false);
      expect(res.cuit).toBe('20301234563');
      expect(res.puntoVenta).toBe(1);
      expect(res.hasCert).toBe(true);
      expect(res.hasPrivateKey).toBe(true);
      expect(res.privateKeyMasked).toBe('••••••••••••••••');
      expect(res.certPreview).toContain('Certificado X.509');
    });

    it('debe rechazar la actualización si el CUIT no cumple con el algoritmo oficial de AFIP', async () => {
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master User',
        role: UserRole.MASTER,
      };

      await expect(
        afipMasterService.updateSettings(
          {
            isEnabled: true,
            isProduction: false,
            cuit: '20301234569', // Inválido
          },
          actor,
        ),
      ).rejects.toThrow('El CUIT ingresado no es válido');
    });

    it('debe actualizar credenciales AFIP, conservar clave privada enmascarada y registrar auditoría inmutable', async () => {
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master User',
        role: UserRole.MASTER,
      };

      const res = await afipMasterService.updateSettings(
        {
          isEnabled: true,
          isProduction: true,
          cuit: '20-30123456-3',
          puntoVenta: 2,
          privateKey: '••••••••••••••••', // Enmascarada -> debe preservarse la original
          defaultConcepto: 1,
          defaultCbteTipo: 1,
        },
        actor,
      );

      expect(mockAuditService.recordAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'MASTER_AFIP_SETTINGS_UPDATED',
          actor,
          targetId: 'GLOBAL_CONFIG:afip',
        }),
      );
    });

    it('debe devolver estructura diagnóstica completa en testConnection y reportar success=false cuando falla la red', async () => {
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master User',
        role: UserRole.MASTER,
      };

      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValueOnce(new Error('network down'));

      try {
        const result = await afipMasterService.testConnection(actor, {
          cuitOverride: '20301234563',
        });

        expect(result.success).toBe(false);
        expect(result).toHaveProperty('environment');
        expect(result.servers).toEqual({
          appServer: 'UNREACHABLE',
          dbServer: 'UNREACHABLE',
          authServer: 'UNREACHABLE',
        });
        expect(result.diagnostics?.cuitValid).toBe(true);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('debe reportar success=true cuando AfipWsfeService responde todos los servidores OK', async () => {
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master User',
        role: UserRole.MASTER,
      };

      const mockWsfe = {
        checkDummy: jest.fn().mockResolvedValue({
          appServer: 'OK',
          dbServer: 'OK',
          authServer: 'OK',
          latencyMs: 120,
          isAllOk: true,
        }),
      };

      const service = new AfipMasterService(
        { db: { collection: jest.fn() } } as any,
        mockSettingsService,
        mockAuditService,
        mockWsfe as any,
      );

      const result = await service.testConnection(actor, {
        cuitOverride: '20301234563',
        isProductionOverride: false,
      });

      expect(mockWsfe.checkDummy).toHaveBeenCalledWith(false, 15000);
      expect(result.success).toBe(true);
      expect(result.servers).toEqual({
        appServer: 'OK',
        dbServer: 'OK',
        authServer: 'OK',
      });
    });

    it('debe preservar el certificado real si el cliente envía el texto de preview al guardar', async () => {
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master User',
        role: UserRole.MASTER,
      };

      const mockSettingsCol = {
        updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
      };
      const service = new AfipMasterService(
        { db: { collection: jest.fn().mockReturnValue(mockSettingsCol) } } as any,
        mockSettingsService,
        mockAuditService,
      );

      await service.updateSettings(
        {
          isEnabled: true,
          cuit: '20301234563',
          cert: 'Certificado X.509 (3 líneas) - [Válido]',
        },
        actor,
      );

      expect(mockSettingsCol.updateOne).toHaveBeenCalledWith(
        { key: 'GLOBAL_CONFIG' },
        expect.objectContaining({
          $set: expect.objectContaining({
            afip: expect.objectContaining({
              cert: '-----BEGIN CERTIFICATE-----\nMIIB...\n-----END CERTIFICATE-----',
            }),
          }),
        }),
        { upsert: true },
      );
    });
  });

  describe('Caché de SettingsService', () => {
    it('debe conservar mercadoPago y afip en caché cuando se actualiza GLOBAL_CONFIG', async () => {
      SettingsService.resetCacheForTesting();
      const existingDoc = {
        key: 'GLOBAL_CONFIG',
        businessName: 'JustiMobile',
        receiptFooterText: 'Gracias',
        maxCrmDiscountPercentage: 50,
        defaultTaxRateBasisPoints: 2100,
        maintenanceMode: { posPaused: false, crmPaused: false, reason: null },
        mercadoPago: { isEnabled: true, isSandbox: true, accessToken: 'TEST-123' },
        afip: { isEnabled: true, isProduction: false, cuit: '20301234563' },
      };

      const mockCol = {
        findOne: jest.fn().mockResolvedValue(existingDoc),
        updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
      };
      const settingsService = new SettingsService(
        { db: { collection: jest.fn().mockReturnValue(mockCol) } } as any,
        mockAuditService,
      );

      const updated = await settingsService.updateSettings(
        { businessName: 'JustiMobile Editado' },
        {
          sub: new Types.ObjectId().toString(),
          email: 'master@justimobile.com',
          fullName: 'Master',
          role: UserRole.MASTER,
        },
      );

      expect(updated.mercadoPago).toEqual(existingDoc.mercadoPago);
      expect(updated.afip).toEqual(existingDoc.afip);

      const cached = await settingsService.getSettings(false);
      expect(cached.mercadoPago).toEqual(existingDoc.mercadoPago);
      expect(cached.afip).toEqual(existingDoc.afip);
      SettingsService.resetCacheForTesting();
    });
  });
});
