import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import * as forge from 'node-forge';
import { Types } from 'mongoose';
import { UserRole } from '../../common/enums/role.enum';
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
} from '../../common/helpers/crypto.helper';
import { inspectX509Certificate } from './domain/afip-secrets.mapper';
import { AfipMasterService } from './services/afip-master.service';
import { ApiKeysService } from './services/api-keys.service';
import { AuditService } from './services/audit.service';
import { SettingsService } from './services/settings.service';
import { WebhookDeliveryService } from './services/webhook-delivery.service';
import { WebhooksService } from './services/webhooks.service';

describe('Master Module (ApiKeysService & Security)', () => {
  let apiKeysService: ApiKeysService;
  let mockApiKeysCol: any;
  let mockAuditService: any;

  beforeEach(() => {
    mockApiKeysCol = {
      insertOne: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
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
      const companyId = new Types.ObjectId();
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master User',
        role: UserRole.MASTER,
        companyId: companyId.toString(),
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
          companyId,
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

    it('debe exigir una empresa seleccionada para crear una clave API', async () => {
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master User',
        role: UserRole.MASTER,
      };

      await expect(
        apiKeysService.createApiKey(
          { name: 'Clave global', scopes: ['sales:read'] },
          actor,
        ),
      ).rejects.toThrow(BadRequestException);
      expect(mockApiKeysCol.insertOne).not.toHaveBeenCalled();
    });

    it('debe impedir crear claves API para una empresa suspendida', async () => {
      const companyId = new Types.ObjectId();
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master User',
        role: UserRole.MASTER,
        companyId: companyId.toString(),
      };
      mockApiKeysCol.findOne.mockResolvedValue({ status: 'SUSPENDED' });

      await expect(
        apiKeysService.createApiKey(
          { name: 'Clave suspendida', scopes: ['sales:read'] },
          actor,
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(mockApiKeysCol.insertOne).not.toHaveBeenCalled();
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
              posId: 'SUCURSAL_LOCALES_2',
            }),
          }),
        }),
        { upsert: true },
      );

      // El Access Token persistido en MongoDB debe estar cifrado en reposo (AES-256-GCM) y descifrar al original
      const persistedMp = mockSettingsCol.updateOne.mock.calls[0][1].$set.mercadoPago;
      expect(isEncryptedSecret(persistedMp.accessToken)).toBe(true);
      expect(decryptSecret(persistedMp.accessToken)).toBe(
        'APP_USR-9876543210-abcdef-1234',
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

      await afipMasterService.updateSettings(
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
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValueOnce(new Error('network down'));

      try {
        const result = await afipMasterService.testConnection({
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

      const result = await service.testConnection({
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

    it('NO debe filtrar credenciales GLOBAL_CONFIG a una empresa secundaria (aislamiento multi-tenant estricto)', async () => {
      SettingsService.resetCacheForTesting();
      const secondaryCompanyId = new Types.ObjectId();
      const mockCompaniesCol = {
        findOne: jest.fn().mockResolvedValue({
          _id: secondaryCompanyId,
          name: 'Empresa Secundaria',
          isDefault: false,
          afip: null,
          mercadoPago: null,
        }),
      };
      const mockSettingsCol = {
        findOne: jest.fn().mockResolvedValue({
          key: 'GLOBAL_CONFIG',
          afip: { isEnabled: true, cuit: '20301234563' },
          mercadoPago: { isEnabled: true, accessToken: 'APP_USR-DEFAULT-SECRET' },
        }),
      };
      const mockDb = {
        collection: jest.fn((name: string) =>
          name === 'companies' ? mockCompaniesCol : mockSettingsCol,
        ),
      };

      const settingsService = new SettingsService(
        { db: mockDb } as any,
        mockAuditService,
      );

      const resolvedAfip = await settingsService.resolveIntegrationSettings(
        'afip',
        secondaryCompanyId.toString(),
      );
      const resolvedMp = await settingsService.resolveIntegrationSettings(
        'mercadoPago',
        secondaryCompanyId.toString(),
      );

      expect(resolvedAfip).toBeNull();
      expect(resolvedMp).toBeNull();
      SettingsService.resetCacheForTesting();
    });

    it('debe rechazar un companyId inválido sin recurrir a credenciales globales', async () => {
      SettingsService.resetCacheForTesting();
      const mockCompaniesCol = { findOne: jest.fn() };
      const mockSettingsCol = { findOne: jest.fn() };
      const mockDb = {
        collection: jest.fn((name: string) =>
          name === 'companies' ? mockCompaniesCol : mockSettingsCol,
        ),
      };
      const settingsService = new SettingsService(
        { db: mockDb } as any,
        mockAuditService,
      );

      await expect(
        settingsService.resolveIntegrationSettings('afip', 'not-an-object-id'),
      ).rejects.toThrow(BadRequestException);
      expect(mockCompaniesCol.findOne).not.toHaveBeenCalled();
      expect(mockSettingsCol.findOne).not.toHaveBeenCalled();
    });

    it('debe rechazar una empresa inexistente sin recurrir a credenciales globales', async () => {
      SettingsService.resetCacheForTesting();
      const mockCompaniesCol = { findOne: jest.fn().mockResolvedValue(null) };
      const mockSettingsCol = { findOne: jest.fn() };
      const mockDb = {
        collection: jest.fn((name: string) =>
          name === 'companies' ? mockCompaniesCol : mockSettingsCol,
        ),
      };
      const settingsService = new SettingsService(
        { db: mockDb } as any,
        mockAuditService,
      );

      await expect(
        settingsService.resolveIntegrationSettings(
          'afip',
          new Types.ObjectId().toString(),
        ),
      ).rejects.toThrow(NotFoundException);
      expect(mockSettingsCol.findOne).not.toHaveBeenCalled();
    });
  });

  describe('WebhooksService (Anti-SSRF y Enmascaramiento de Secretos)', () => {
    it('debe rechazar URLs internas/privadas (anti-SSRF) y enmascarar signingSecret en listWebhooks', async () => {
      const inserted: any[] = [];
      const mockWebhooksCol = {
        insertOne: jest.fn().mockImplementation(async (doc) => {
          inserted.push(doc);
          return { acknowledged: true };
        }),
        find: jest.fn().mockReturnValue({
          sort: () => ({
            toArray: async () => inserted,
          }),
        }),
      };
      const service = new WebhooksService(
        { db: { collection: jest.fn().mockReturnValue(mockWebhooksCol) } } as any,
        mockAuditService,
        {} as any,
      );
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'master@justimobile.com',
        fullName: 'Master',
        role: UserRole.MASTER,
      };

      await expect(
        service.createWebhook(
          {
            name: 'SSRF Metadata',
            targetUrl: 'http://169.254.169.254/latest/meta-data',
            events: ['sale.completed'],
          },
          actor,
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.createWebhook(
          {
            name: 'SSRF Localhost',
            targetUrl: 'http://127.0.0.1:3000/internal',
            events: ['sale.completed'],
          },
          actor,
        ),
      ).rejects.toThrow(BadRequestException);

      const created = await service.createWebhook(
        {
          name: 'ERP Externo',
          targetUrl: 'https://erp.ejemplo.com/hooks/justimobile',
          events: ['sale.completed'],
        },
        actor,
      );

      expect(created.signingSecret).toMatch(/^whsec_/);
      expect(isEncryptedSecret(inserted[0].signingSecret)).toBe(true);

      const listed = await service.listWebhooks(actor);
      expect(listed[0].signingSecret).toContain('****');
      expect(listed[0].signingSecret).not.toBe(created.signingSecret);
    });

    it('debe filtrar dispatchWebhookEvent por companyId del evento sin cruzar webhooks de otra empresa', async () => {
      const companyA = new Types.ObjectId();
      const companyB = new Types.ObjectId();
      const findMock = jest.fn().mockReturnValue({
        toArray: jest.fn().mockResolvedValue([]),
      });
      const service = new WebhookDeliveryService({
        db: { collection: jest.fn().mockReturnValue({ find: findMock }) },
      } as any);

      await service.dispatchWebhookEvent(
        'sale.completed',
        { _id: new Types.ObjectId(), companyId: companyA },
        companyA.toString(),
      );

      expect(findMock).toHaveBeenCalledWith({
        isActive: true,
        events: 'sale.completed',
        $or: [
          { companyId: companyA },
          { companyId: null },
          { companyId: { $exists: false } },
        ],
      });
      expect(findMock.mock.calls[0][0].$or).not.toContainEqual({
        companyId: companyB,
      });
    });

    it('AuditService debe guardar y filtrar registros por companyId', async () => {
      const companyId = new Types.ObjectId();
      const insertOne = jest.fn().mockResolvedValue({ acknowledged: true });
      const find = jest.fn().mockReturnValue({
        sort: () => ({
          limit: () => ({
            toArray: async () => [],
          }),
        }),
      });
      const auditService = new AuditService({
        db: { collection: jest.fn().mockReturnValue({ insertOne, find }) },
      } as any);

      await auditService.recordAuditLog({
        action: 'SALE_CANCELLED',
        actor: {
          sub: new Types.ObjectId().toString(),
          email: 'admin@empresa.com',
          fullName: 'Admin',
          role: UserRole.ADMIN,
          companyId: companyId.toString(),
        },
        targetCollection: 'sales',
        targetId: 'sale-1',
      });

      expect(insertOne).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'SALE_CANCELLED',
          companyId,
        }),
      );

      await auditService.listAuditLogs(
        {
          sub: new Types.ObjectId().toString(),
          email: 'admin@empresa.com',
          fullName: 'Admin',
          role: UserRole.ADMIN,
          companyId: companyId.toString(),
        },
        50,
        companyId.toString(),
        'SALE_CANCELLED',
      );
      expect(find).toHaveBeenCalledWith({
        companyId,
        action: 'SALE_CANCELLED',
      });
    });

    it('inspectX509Certificate debe extraer vigencia, días restantes y vencimiento usando node-forge', () => {
      const keys = forge.pki.rsa.generateKeyPair(512);
      const createPem = (daysOffset: number) => {
        const cert = forge.pki.createCertificate();
        cert.publicKey = keys.publicKey;
        cert.serialNumber = '01';
        cert.validity.notBefore = new Date(Date.now() - 86_400_000 * 10);
        cert.validity.notAfter = new Date(Date.now() + 86_400_000 * daysOffset);
        const attrs = [{ name: 'commonName', value: 'JustiMobile Test' }];
        cert.setSubject(attrs);
        cert.setIssuer(attrs);
        cert.sign(keys.privateKey);
        return forge.pki.certificateToPem(cert);
      };

      const validStatus = inspectX509Certificate(createPem(60));
      expect(validStatus).not.toBeNull();
      expect(validStatus!.isExpired).toBe(false);
      expect(validStatus!.daysRemaining).toBeGreaterThanOrEqual(59);
      expect(validStatus!.subjectCn).toBe('JustiMobile Test');

      const expiredStatus = inspectX509Certificate(createPem(-2));
      expect(expiredStatus).not.toBeNull();
      expect(expiredStatus!.isExpired).toBe(true);

      expect(inspectX509Certificate('no-pem')).toBeNull();
    });
  });

  describe('Webhooks Salientes y Prueba Manual (WebhooksService)', () => {
    const actor = {
      sub: new Types.ObjectId().toString(),
      email: 'master@justimobile.com',
      fullName: 'Master User',
      role: UserRole.MASTER,
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('debe aplicar companyId al probar y eliminar webhooks', async () => {
      const companyA = new Types.ObjectId();
      const webhookId = new Types.ObjectId();
      const findOne = jest.fn().mockResolvedValue(null);
      const findOneAndDelete = jest.fn().mockResolvedValue(null);
      const service = new WebhooksService(
        {
          db: {
            collection: jest.fn().mockReturnValue({
              findOne,
              findOneAndDelete,
            }),
          },
        } as any,
        { recordAuditLog: jest.fn() } as any,
        { sendSignedWebhook: jest.fn() } as any,
      );
      const actor = {
        sub: new Types.ObjectId().toString(),
        email: 'admin-a@empresa.com',
        fullName: 'Admin A',
        role: UserRole.ADMIN,
        companyId: companyA.toString(),
      };

      await expect(
        service.testWebhook(webhookId.toString(), actor),
      ).rejects.toThrow(NotFoundException);
      await expect(
        service.deleteWebhook(webhookId.toString(), actor),
      ).rejects.toThrow(NotFoundException);

      expect(findOne).toHaveBeenCalledWith({
        _id: webhookId,
        companyId: companyA,
      });
      expect(findOneAndDelete).toHaveBeenCalledWith({
        _id: webhookId,
        companyId: companyA,
      });
    });

    it('debe rechazar testWebhook con un ID inválido', async () => {
      const webhooksService = new WebhooksService(
        { db: { collection: jest.fn() } } as any,
        { recordAuditLog: jest.fn() } as any,
        {} as any,
      );

      await expect(
        webhooksService.testWebhook('not-an-objectid', actor),
      ).rejects.toThrow(BadRequestException);
    });

    it('debe lanzar NotFoundException si el webhook a probar no existe', async () => {
      const webhooksCol = { findOne: jest.fn().mockResolvedValue(null) };
      const webhooksService = new WebhooksService(
        { db: { collection: jest.fn().mockReturnValue(webhooksCol) } } as any,
        { recordAuditLog: jest.fn() } as any,
        {} as any,
      );

      await expect(
        webhooksService.testWebhook(new Types.ObjectId().toString(), actor),
      ).rejects.toThrow(NotFoundException);
    });

    it('debe enviar evento firmado webhook.test, registrar lastStatusCode y devolver delivered: true', async () => {
      const webhookId = new Types.ObjectId();
      const webhooksCol = {
        findOne: jest.fn().mockResolvedValue({
          _id: webhookId,
          name: 'ERP Ventas',
          targetUrl: 'https://erp.ejemplo.com/hooks',
          signingSecret: encryptSecret('whsec_test_1234567890'),
          events: ['sale.completed'],
          isActive: true,
        }),
        updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
      };
      const auditSvc = { recordAuditLog: jest.fn().mockResolvedValue(undefined) };
      const connection = {
        db: { collection: jest.fn().mockReturnValue(webhooksCol) },
      };
      const webhooksService = new WebhooksService(
        connection as any,
        auditSvc as any,
        new WebhookDeliveryService(connection as any),
      );

      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue({ ok: true, status: 202 } as Response);

      const res = await webhooksService.testWebhook(webhookId.toString(), actor);

      expect(res.id).toBe(webhookId.toString());
      expect(res.delivered).toBe(true);
      expect(res.statusCode).toBe(202);
      expect(res.error).toBeNull();
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://erp.ejemplo.com/hooks',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'X-JustiMobile-Event': 'webhook.test',
            'X-JustiMobile-Signature': expect.stringMatching(/^sha256=[0-9a-f]{64}$/),
          }),
        }),
      );
      expect(webhooksCol.updateOne).toHaveBeenCalledWith(
        { _id: webhookId },
        expect.objectContaining({
          $set: expect.objectContaining({
            lastStatusCode: 202,
            lastError: null,
            lastTriggeredAt: expect.any(Date),
          }),
        }),
      );
      expect(auditSvc.recordAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'WEBHOOK_TESTED' }),
      );
    });
  });
});
