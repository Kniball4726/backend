import { Types } from 'mongoose';
import { UserRole } from '../../common/enums/role.enum';
import {
  COLLECTION_NAMES,
  MONGO_COLLECTION_SCHEMAS,
} from '../../database/json-schemas/collections.json-schema';
import { MONGO_COLLECTION_INDEXES } from '../../database/indexes/collections.indexes';
import { CrmService } from '../crm/crm.service';
import { ProductsService } from '../catalog/services/products.service';
import {
  calculateSaleTotals,
  generateReceiptNumber,
} from './domain/sale-pricing.calculator';
import { SalesQueryService } from './services/sales-query.service';
import { SalesService } from './sales.service';

describe('POS + CRM (DB-First & Mobile-First Architecture)', () => {
  describe('Escáner de Código de Barras (Lector Físico HID y Cámara Móvil)', () => {
    it('debe limpiar caracteres de lector físico (\\r\\n), normalizar GTIN-14/EAN-13 y hacer fallback por SKU corto', async () => {
      const mockProduct = {
        sku: '2537',
        name: 'Gel energy frutilla x 32 gr',
        price: 1870,
        barcode: '7798139076012',
      };

      const mockProductModel = {
        findOne: jest.fn().mockImplementation((filter: Record<string, unknown>) => ({
          lean: jest.fn().mockImplementation(async () => {
            const bcFilter = filter.barcode as { $in?: string[] } | undefined;
            if (bcFilter?.$in?.includes('7798139076012')) {
              return mockProduct;
            }
            if (filter.sku === '297') {
              return {
                sku: '297',
                name: 'Muscle Protein Bar - 100 g Chocolate',
                price: 7360,
                barcode: null,
              };
            }
            return null;
          }),
        })),
      };

      const productsService = new ProductsService(
        {} as never,
        mockProductModel as never,
      );

      // 1. Lector físico Bluetooth/USB enviando sufijo Enter (\r\n) y cámara enviando GTIN-14 con 0 inicial
      const fromScanner = await productsService.findByBarcode(
        '07798139076012\r\n',
      );
      expect(fromScanner.sku).toBe('2537');

      // 2. Fallback por código corto (SKU 297 que no tiene código de barras en el Excel)
      const fromShortSku = await productsService.findByBarcode('297');
      expect(fromShortSku.name).toBe('Muscle Protein Bar - 100 g Chocolate');
    });
  });
  describe('Calculadora de Dominio de Ventas (sale-pricing.calculator)', () => {
    it('debe calcular centavos exactos sin errores de punto flotante y generar folios válidos', () => {
      const totals = calculateSaleTotals({
        subtotalCents: 10000,
        rawTaxCents: 1600,
        discountPercentageApplied: 25,
      });

      expect(totals.discountCents).toBe(2500);
      expect(totals.taxCents).toBe(1200);
      expect(totals.totalCents).toBe(8700);

      const folio = generateReceiptNumber(new Date('2026-11-09T12:00:00Z'));
      expect(folio).toMatch(/^POS-20261109-[A-F0-9]{6}$/);
    });
  });
  describe('Capa DB-First ($jsonSchema e Índices)', () => {
    it('debe definir las 12 colecciones core, tesorería y master con validación estricta $jsonSchema', () => {
      const names = MONGO_COLLECTION_SCHEMAS.map((c) => c.name);
      expect(names).toEqual([
        COLLECTION_NAMES.USERS,
        COLLECTION_NAMES.CUSTOMERS,
        COLLECTION_NAMES.CATEGORIES,
        COLLECTION_NAMES.PRODUCTS,
        COLLECTION_NAMES.INVENTORY_MOVEMENTS,
        COLLECTION_NAMES.SALES,
        COLLECTION_NAMES.CASH_REGISTERS,
        COLLECTION_NAMES.CASH_OPERATIONS,
        COLLECTION_NAMES.API_KEYS,
        COLLECTION_NAMES.SYSTEM_SETTINGS,
        COLLECTION_NAMES.WEBHOOKS,
        COLLECTION_NAMES.AUDIT_LOGS,
      ]);

      for (const schema of MONGO_COLLECTION_SCHEMAS) {
        expect(schema.validationLevel).toBe('strict');
        expect(schema.validationAction).toBe('error');
        expect(schema.validator).toHaveProperty('$jsonSchema');
      }
    });

    it('debe requerir fullName, email y activeDiscount en la colección customers del CRM', () => {
      const customersSchema = MONGO_COLLECTION_SCHEMAS.find(
        (c) => c.name === COLLECTION_NAMES.CUSTOMERS,
      );
      const jsonSchema = customersSchema?.validator.$jsonSchema as {
        required: string[];
      };
      expect(jsonSchema.required).toEqual(
        expect.arrayContaining([
          'fullName',
          'email',
          'activeDiscount',
          'createdAt',
          'updatedAt',
        ]),
      );
    });

    it('debe incluir índices únicos para email en CRM e idempotencyKey en ventas', () => {
      const customerEmailIdx = MONGO_COLLECTION_INDEXES.find(
        (i) =>
          i.collection === COLLECTION_NAMES.CUSTOMERS &&
          i.options.name === 'idx_customers_email_unique',
      );
      const saleIdempotencyIdx = MONGO_COLLECTION_INDEXES.find(
        (i) =>
          i.collection === COLLECTION_NAMES.SALES &&
          i.options.name === 'idx_sales_company_idempotency_unique',
      );

      expect(customerEmailIdx?.options.unique).toBe(true);
      expect(saleIdempotencyIdx?.options.unique).toBe(true);
    });
  });

  describe('Flujo CRM -> Cotización de Venta con Descuento de 1 Uso', () => {
    it('debe registrar fecha/hora automáticamente al cargar un cliente con descuento en CRM', async () => {
      const createdMock = {
        _id: new Types.ObjectId(),
        fullName: 'Carlos Ruiz',
        email: 'carlos.ruiz@correo.com',
        activeDiscount: {
          isAvailable: true,
          percentage: 20,
          assignedAt: new Date(),
          assignedByUserId: new Types.ObjectId(),
          consumedAt: null,
          consumedInSaleNumber: null,
        },
        discountHistory: [],
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const mockCustomerModel = {
        findOne: jest.fn().mockReturnValue({
          exec: jest.fn().mockResolvedValue(null),
        }),
        create: jest.fn().mockImplementation(async (doc) => ({
          toObject: () => ({
            ...createdMock,
            ...doc,
            createdAt: new Date(),
            updatedAt: new Date(),
          }),
        })),
      };

      const crmService = new CrmService(mockCustomerModel as never);
      const crmUserId = new Types.ObjectId().toString();

      const result = await crmService.registerCustomerWithDiscount(
        {
          fullName: 'Carlos Ruiz',
          email: 'carlos.ruiz@correo.com',
          discountPercentage: 20,
        },
        crmUserId,
      );

      expect(result.fullName).toBe('Carlos Ruiz');
      expect(result.email).toBe('carlos.ruiz@correo.com');
      expect(result.activeDiscount.isAvailable).toBe(true);
      expect(result.activeDiscount.percentage).toBe(20);
      expect(result.activeDiscount.assignedAt).toBeInstanceOf(Date);
    });

    it('debe aplicar el porcentaje de descuento del CRM sobre la compra al cotizar en el POS', async () => {
      const productId = new Types.ObjectId();
      const customerId = new Types.ObjectId();

      const mockProductModel = {
        find: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            {
              _id: productId,
              sku: 'PROD-100',
              name: 'Producto Prueba',
              priceCents: 10000, // $100.00
              taxRateBasisPoints: 1600, // 16%
              trackInventory: true,
              stock: 10,
              isActive: true,
            },
          ]),
        }),
      };

      const mockCrmService = {
        findById: jest.fn().mockResolvedValue({
          _id: customerId,
          fullName: 'Cliente Con Descuento',
          email: 'cliente@crm.com',
          activeDiscount: {
            isAvailable: true,
            percentage: 15, // 15% cargado por el rol CRM
          },
        }),
      };

      const salesService = new SalesService(
        {} as never,
        {} as never,
        mockProductModel as never,
        {} as never,
        mockCrmService as never,
      );

      const preview = await salesService.previewSale({
        items: [{ productId: productId.toString(), quantity: 2 }],
        customerId: customerId.toString(),
        applyCustomerDiscount: true,
      });

      // Subtotal: 2 * $100.00 = $200.00 (20000 centavos)
      // Descuento 15%: $30.00 (3000 centavos)
      // Base tras descuento: $170.00 (17000 centavos)
      // IVA 16% sobre $170.00: $27.20 (2720 centavos)
      // Total final: $197.20 (19720 centavos)
      expect(preview.subtotalCents).toBe(20000);
      expect(preview.discountPercentageApplied).toBe(15);
      expect(preview.discountCents).toBe(3000);
      expect(preview.taxCents).toBe(2720);
      expect(preview.totalCents).toBe(19720);
    });

    it('debe permitir modificar el precio unitario (customPriceCents) desde el POS sin alterar el catálogo maestro', async () => {
      const productId = new Types.ObjectId();

      const mockProductModel = {
        find: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            {
              _id: productId,
              sku: 'SUPP-CUSTOM',
              name: 'Creatina Micronizada 300g',
              priceCents: 15000, // Catálogo maestro: $150.00
              taxRateBasisPoints: 2100, // 21% IVA
              trackInventory: false,
              stock: 50,
              isActive: true,
            },
          ]),
        }),
      };

      const salesService = new SalesService(
        {} as never,
        {} as never,
        mockProductModel as never,
        {} as never,
        {} as never,
      );

      // Vendedor modifica el precio a $120.00 (12000 centavos) para 2 unidades
      const preview = await salesService.previewSale({
        items: [
          {
            productId: productId.toString(),
            quantity: 2,
            customPriceCents: 12000,
          },
        ],
        applyCustomerDiscount: false,
      });

      expect(preview.items[0].unitPriceCents).toBe(12000);
      expect(preview.items[0].lineSubtotalCents).toBe(24000); // 2 * 12000
      expect(preview.subtotalCents).toBe(24000);
      // IVA 21% sobre 24000 = 5040 centavos
      expect(preview.taxCents).toBe(5040);
      expect(preview.totalCents).toBe(29040);
    });

    it('debe aplicar descuento por ítem (discountPercentage: 15) en formato -15% sobre el precio del vendedor', async () => {
      const productId = new Types.ObjectId();

      const mockProductModel = {
        find: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            {
              _id: productId,
              sku: 'WHEY-100',
              name: 'Proteína Whey 1kg',
              priceCents: 20000, // $200.00
              taxRateBasisPoints: 2100, // 21% IVA
              trackInventory: false,
              stock: 30,
              isActive: true,
            },
          ]),
        }),
      };

      const salesService = new SalesService(
        {} as never,
        {} as never,
        mockProductModel as never,
        {} as never,
        {} as never,
      );

      // Descuento del 15% cargado por el vendedor (-15) sobre 1 unidad de $200.00
      const preview = await salesService.previewSale({
        items: [
          {
            productId: productId.toString(),
            quantity: 1,
            discountPercentage: 15,
          },
        ],
        applyCustomerDiscount: false,
      });

      // Precio con descuento: $200 * (1 - 0.15) = $170.00 (17000 centavos)
      expect(preview.items[0].unitPriceCents).toBe(17000);
      expect(preview.items[0].lineSubtotalCents).toBe(17000);
      expect(preview.subtotalCents).toBe(17000);
      // IVA 21% sobre 17000 = 3570 centavos
      expect(preview.taxCents).toBe(3570);
      expect(preview.totalCents).toBe(20570);
    });
  });

  describe('Dashboard de Inteligencia de Negocios (BI Analytics)', () => {
    it('debe agregar correctamente KPIs, desglose de formas de pago, top productos y flujo operativo', async () => {
      const cashierId = new Types.ObjectId();
      const mockSales = [
        {
          _id: new Types.ObjectId(),
          receiptNumber: 'B-0001-00000100',
          cashierId,
          status: 'COMPLETED',
          createdAt: new Date(),
          subtotalCents: 500000,
          discountCents: 50000,
          totalCents: 450000, // $4,500.00
          customerSnapshot: {
            fullName: 'Cliente CRM VIP',
            discountPercentageApplied: 10,
          },
          items: [
            {
              sku: 'WHEY-1KG',
              name: 'Proteína Whey 1kg',
              quantity: 2,
              lineSubtotalCents: 500000,
            },
          ],
          payments: [
            {
              method: 'TRANSFER',
              amountCents: 450000,
              reference: 'MP-20261110-123456',
            },
          ],
        },
        {
          _id: new Types.ObjectId(),
          receiptNumber: 'B-0001-00000101',
          cashierId,
          status: 'COMPLETED',
          createdAt: new Date(),
          subtotalCents: 300000,
          discountCents: 0,
          totalCents: 300000, // $3,000.00
          customerSnapshot: null,
          items: [
            {
              sku: 'CREA-300G',
              name: 'Creatina Creapure 300g',
              quantity: 1,
              lineSubtotalCents: 300000,
            },
          ],
          payments: [
            {
              method: 'CASH',
              amountCents: 300000,
              reference: null,
            },
          ],
        },
      ];

      const mockSaleModel = {
        find: jest.fn().mockReturnValue({
          sort: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue(mockSales),
          }),
        }),
      };

      const mockConnection = {
        db: {
          collection: jest.fn().mockImplementation((name: string) => {
            if (name === 'users') {
              return {
                find: jest.fn().mockReturnValue({
                  toArray: jest.fn().mockResolvedValue([
                    {
                      _id: cashierId,
                      fullName: 'Cajero Local',
                      email: 'cajero@justimobile.com',
                      branch: 'LOCALES',
                    },
                  ]),
                }),
              };
            }
            if (name === 'cash_operations') {
              return {
                find: jest.fn().mockReturnValue({
                  toArray: jest.fn().mockResolvedValue([
                    {
                      type: 'GASTO',
                      amountCents: 150000, // $1,500.00
                      branch: 'LOCALES',
                    },
                  ]),
                }),
              };
            }
            return {
              find: jest.fn().mockReturnValue({
                toArray: jest.fn().mockResolvedValue([]),
              }),
            };
          }),
        },
      };

      const salesService = new SalesService(
        mockConnection as never,
        mockSaleModel as never,
        {} as never,
        {} as never,
        {} as never,
      );

      const bi = await salesService.getBusinessIntelligence('7d', 'ALL');

      // 1. Resumen ejecutivo
      expect(bi.summary.totalRevenuePesos).toBe(7500); // 4500 + 3000
      expect(bi.summary.totalTransactions).toBe(2);
      expect(bi.summary.averageTicketPesos).toBe(3750);
      expect(bi.summary.totalExpensesPesos).toBe(1500);
      expect(bi.summary.operatingCashFlowPesos).toBe(6000); // 7500 - 1500

      // 2. Mix de cobro
      const mpPay = bi.paymentMix.find((p) => p.label === 'QR Mercado Pago');
      expect(mpPay).toBeDefined();
      expect(mpPay?.totalPesos).toBe(4500);

      const cashPay = bi.paymentMix.find((p) => p.label === 'Efectivo');
      expect(cashPay).toBeDefined();
      expect(cashPay?.totalPesos).toBe(3000);

      // 3. Top Productos
      expect(bi.topProducts.length).toBeGreaterThan(0);
      expect(bi.topProducts[0].sku).toBe('WHEY-1KG');
      expect(bi.topProducts[0].unitsSold).toBe(2);

      // 4. Fidelización CRM
      expect(bi.crmInsights.crmSalesCount).toBe(1);
      expect(bi.crmInsights.crmAdoptionRate).toBe(50);
      expect(bi.crmInsights.totalCrmDiscountPesos).toBe(500);
    });
  });

  describe('Integración AFIP en SalesTransactionService', () => {
    const buildTransactionMocks = () => {
      const productId = new Types.ObjectId();
      const saleId = new Types.ObjectId();
      const cashierId = new Types.ObjectId();
      const session = {
        withTransaction: jest.fn(async (fn: () => Promise<void>) => fn()),
        endSession: jest.fn().mockResolvedValue(undefined),
      };
      const mockConnection = {
        startSession: jest.fn().mockResolvedValue(session),
      };
      const mockSaleModel = {
        findOne: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(null),
          session: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue(null),
          }),
        }),
        create: jest.fn().mockResolvedValue([
          {
            toObject: () => ({
              _id: saleId,
              receiptNumber: 'POS-20261120-ABCDEF',
              totalCents: 10000,
            }),
          },
        ]),
      };
      const mockProductModel = {
        find: jest.fn().mockReturnValue({
          session: jest.fn().mockReturnValue({
            exec: jest.fn().mockResolvedValue([
              {
                _id: productId,
                sku: 'WHEY-1',
                name: 'Whey 1kg',
                priceCents: 10000,
                taxRateBasisPoints: 0,
                trackInventory: false,
                isActive: true,
              },
            ]),
          }),
        }),
      };
      return { productId, saleId, cashierId, mockConnection, mockSaleModel, mockProductModel };
    };

    it('debe emitir la factura electrónica AFIP fuera de la transacción cuando AFIP está habilitado', async () => {
      const { productId, saleId, cashierId, mockConnection, mockSaleModel, mockProductModel } =
        buildTransactionMocks();

      const fakeInvoice = {
        cae: '76450111222333',
        caeVto: '20261130',
        cbteTipo: 6,
        puntoVenta: 1,
        cbteNumero: 12,
        docTipo: 99,
        docNro: '0',
        qrData: 'https://www.afip.gob.ar/fe/qr/?p=abc',
      };
      const mockAfip = {
        isAfipEnabled: jest.fn().mockResolvedValue(true),
        emitElectronicInvoiceForSale: jest.fn().mockResolvedValue(fakeInvoice),
      };

      const salesService = new SalesService(
        mockConnection as never,
        mockSaleModel as never,
        mockProductModel as never,
        { insertMany: jest.fn() } as never,
        {} as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mockAfip as never,
      );

      const companyId = new Types.ObjectId().toString();
      const res = await salesService.createSale(
        {
          items: [{ productId: productId.toString(), quantity: 1 }],
          applyCustomerDiscount: false,
          payments: [{ method: 'CASH', amountCents: 10000, reference: null }],
          fiscal: { cbteTipoOverride: 6 },
        },
        cashierId.toString(),
        'idem-afip-ok-1',
        'LOCALES',
        companyId,
      );

      expect(mockAfip.isAfipEnabled).toHaveBeenCalledWith(companyId);
      expect(mockAfip.emitElectronicInvoiceForSale).toHaveBeenCalledWith(
        saleId.toString(),
        expect.objectContaining({
          companyId,
          cbteTipoOverride: 6,
        }),
      );
      expect((res.sale as any).afipInvoice).toEqual(fakeInvoice);
      expect((res as any).afipError).toBeUndefined();
    });

    it('debe conservar la venta registrada y devolver afipError si AFIP rechaza o cae', async () => {
      const { productId, cashierId, mockConnection, mockSaleModel, mockProductModel } =
        buildTransactionMocks();

      const mockAfip = {
        isAfipEnabled: jest.fn().mockResolvedValue(true),
        emitElectronicInvoiceForSale: jest
          .fn()
          .mockRejectedValue(new Error('AFIP WSAA timeout')),
      };

      const salesService = new SalesService(
        mockConnection as never,
        mockSaleModel as never,
        mockProductModel as never,
        { insertMany: jest.fn() } as never,
        {} as never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        mockAfip as never,
      );

      const res = await salesService.createSale(
        {
          items: [{ productId: productId.toString(), quantity: 1 }],
          applyCustomerDiscount: false,
          payments: [{ method: 'CASH', amountCents: 10000, reference: null }],
        },
        cashierId.toString(),
        'idem-afip-err-1',
        'LOCALES',
      );

      expect(res.idempotentReplay).toBe(false);
      expect(res.sale).toBeDefined();
      expect((res as any).afipError).toContain('AFIP WSAA timeout');
    });
  });

  describe('Aislamiento multi-tenant y paginación en SalesQueryService', () => {
    it('debe incluir companyId al buscar la caja abierta en findAllSales(activeRegisterOnly=true) y aplicar paginación', async () => {
      const companyId = new Types.ObjectId().toString();
      const cashierId = new Types.ObjectId().toString();
      const regFindOne = jest.fn().mockResolvedValue({
        _id: new Types.ObjectId(),
        openedAt: new Date('2026-11-28T08:00:00.000Z'),
      });
      const mockConn = {
        db: {
          collection: jest.fn((name: string) => {
            if (name === COLLECTION_NAMES.CASH_REGISTERS) {
              return { findOne: regFindOne };
            }
            return { find: jest.fn().mockReturnValue({ toArray: jest.fn().mockResolvedValue([]) }) };
          }),
        },
      };
      const leanMock = jest.fn().mockResolvedValue([]);
      const limitMock = jest.fn().mockReturnValue({ lean: leanMock });
      const skipMock = jest.fn().mockReturnValue({ limit: limitMock });
      const sortMock = jest.fn().mockReturnValue({ skip: skipMock, limit: limitMock });
      const mockSaleModel = { find: jest.fn().mockReturnValue({ sort: sortMock }) };

      const queryService = new SalesQueryService(mockConn as never, mockSaleModel as never);
      await queryService.findAllSales(
        50,
        {
          sub: cashierId,
          email: 'cajero@empresa.com',
          fullName: 'Cajero',
          role: UserRole.CASHIER,
          companyId,
        },
        undefined,
        true,
        { page: 2 },
      );

      expect(regFindOne).toHaveBeenCalledWith(
        expect.objectContaining({
          companyId: new Types.ObjectId(companyId),
          userId: new Types.ObjectId(cashierId),
          status: 'ABIERTA',
        }),
      );
      expect(skipMock).toHaveBeenCalledWith(50);
      expect(limitMock).toHaveBeenCalledWith(50);
    });

    it('debe limitar la búsqueda del snapshot del cajero al tenant de la venta', async () => {
      const companyId = new Types.ObjectId();
      const cashierId = new Types.ObjectId();
      const userFind = jest.fn().mockReturnValue({
        toArray: jest.fn().mockResolvedValue([
          { _id: cashierId, fullName: 'Cajero A', email: 'a@empresa.com' },
        ]),
      });
      const mockConn = {
        db: {
          collection: jest.fn().mockReturnValue({ find: userFind }),
        },
      };
      const sale = { cashierId, companyId, receiptNumber: 'A-001' };
      const mockSaleModel = {
        find: jest.fn().mockReturnValue({
          sort: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({
              lean: jest.fn().mockResolvedValue([sale]),
            }),
          }),
        }),
      };
      const queryService = new SalesQueryService(
        mockConn as never,
        mockSaleModel as never,
      );

      await queryService.findAllSales(50, {
        sub: new Types.ObjectId().toString(),
        email: 'admin@empresa.com',
        fullName: 'Admin',
        role: UserRole.ADMIN,
        companyId: companyId.toString(),
      });

      expect(userFind).toHaveBeenCalledWith(
        expect.objectContaining({
          _id: { $in: [cashierId] },
          companyId,
        }),
        expect.any(Object),
      );
    });

    it('debe filtrar previewSale y consumeCustomerDiscountInTransaction por companyId', async () => {
      const companyId = new Types.ObjectId().toString();
      const productId = new Types.ObjectId();
      const customerId = new Types.ObjectId();

      const mockProductModel = {
        find: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([
            {
              _id: productId,
              sku: 'SKU-TENANT',
              name: 'Producto Tenant',
              priceCents: 10000,
              taxRateBasisPoints: 2100,
              trackInventory: false,
              stock: 10,
              isActive: true,
            },
          ]),
        }),
      };

      const mockCrmService = {
        findById: jest.fn().mockResolvedValue({
          _id: customerId,
          fullName: 'Cliente Tenant',
          email: 'cliente@tenant.com',
          activeDiscount: { isAvailable: true, percentage: 10 },
        }),
      };

      const salesService = new SalesService(
        {} as never,
        {} as never,
        mockProductModel as never,
        {} as never,
        mockCrmService as never,
      );

      await salesService.previewSale(
        {
          items: [{ productId: productId.toString(), quantity: 1 }],
          customerId: customerId.toString(),
          applyCustomerDiscount: true,
        },
        companyId,
      );

      expect(mockProductModel.find).toHaveBeenCalledWith({
        _id: { $in: [productId] },
        isActive: true,
        companyId: new Types.ObjectId(companyId),
      });
      expect(mockCrmService.findById).toHaveBeenCalledWith(
        customerId.toString(),
        companyId,
      );

      const findOneAndUpdate = jest.fn().mockReturnValue({
        exec: jest.fn().mockResolvedValue({
          _id: customerId,
          fullName: 'Cliente Tenant',
          email: 'cliente@tenant.com',
          activeDiscount: { percentage: 10 },
        }),
      });
      const updateOne = jest.fn().mockReturnValue({ exec: jest.fn().mockResolvedValue({}) });
      const crm = new CrmService({ findOneAndUpdate, updateOne } as never);
      await crm.consumeCustomerDiscountInTransaction(
        customerId.toString(),
        'POS-1',
        undefined,
        companyId,
      );

      expect(findOneAndUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          _id: customerId,
          companyId: new Types.ObjectId(companyId),
        }),
        expect.any(Object),
        expect.any(Object),
      );
    });
  });
});
