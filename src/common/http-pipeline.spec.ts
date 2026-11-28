import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { APP_FILTER, APP_PIPE, Reflector } from '@nestjs/core';
import { getConnectionToken } from '@nestjs/mongoose';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createHmac, randomUUID } from 'crypto';
import { Types } from 'mongoose';
import { createZodDto, ZodValidationPipe } from 'nestjs-zod';
import { z } from 'zod';
import { COLLECTION_NAMES } from '../database/json-schemas/constants';
import { MercadoPagoWebhookController } from '../modules/sales/mercadopago-webhook.controller';
import { MercadoPagoPosService } from '../modules/sales/services/mercadopago-pos.service';
import { SettingsService } from '../modules/master/services/settings.service';
import { CurrentUser } from './decorators/current-user.decorator';
import { Roles } from './decorators/roles.decorator';
import { Throttle } from './decorators/throttle.decorator';
import { AuthenticatedUser, UserRole } from './enums/role.enum';
import { AllExceptionsFilter } from './filters/all-exceptions.filter';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { RateLimiterGuard } from './guards/rate-limiter.guard';
import { RolesGuard } from './guards/roles.guard';
import { invalidateCompanyStatusCache } from './helpers/tenant.helper';

const TestOrderSchema = z.object({
  amount: z.number().int().positive(),
});

class TestOrderDto extends createZodDto(TestOrderSchema) {}

@Controller('pipeline-test')
class HttpPipelineTestController {
  @Get('ping')
  ping() {
    return { ok: true };
  }

  @Post('orders')
  @HttpCode(HttpStatus.OK)
  createOrder(@Body() dto: TestOrderDto) {
    return { receivedAmount: dto.amount };
  }

  @Get('rate-limited')
  @UseGuards(RateLimiterGuard)
  @Throttle({ limit: 2, ttlSeconds: 60 })
  limited() {
    return { ok: true };
  }

  @Get('protected-admin')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  protectedAdmin(@CurrentUser() user: AuthenticatedUser) {
    return { email: user.email, companyId: user.companyId ?? null };
  }

  @Get('protected-master')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.MASTER)
  protectedMaster() {
    return { ok: true };
  }
}

describe('Integración HTTP Fastify + Pipes + Guards + Filters', () => {
  let app: NestFastifyApplication;
  let companyStatus: 'ACTIVE' | 'SUSPENDED';
  let webhookSecret: string | null;
  const companyId = new Types.ObjectId();
  const validApiKey = 'jmk_live_http_test_key_123';
  let validApiKeyHash: string;
  let mockMpPos: { processWebhookPayment: jest.Mock };

  beforeAll(async () => {
    const { createHash } = await import('crypto');
    validApiKeyHash = createHash('sha256').update(validApiKey).digest('hex');
    companyStatus = 'ACTIVE';
    webhookSecret = 'mp_http_secret_999';
    mockMpPos = {
      processWebhookPayment: jest.fn().mockResolvedValue(null),
    };

    const mockConnection = {
      db: {
        collection: (name: string) => {
          if (name === COLLECTION_NAMES.API_KEYS) {
            return {
              findOneAndUpdate: jest.fn(async (query: any) => {
                if (query.keyHash !== validApiKeyHash) return null;
                return {
                  _id: new Types.ObjectId(),
                  createdByUserId: new Types.ObjectId(),
                  keyPrefix: 'jmk_live',
                  name: 'Integración Test',
                  companyId,
                  scopes: ['*'],
                };
              }),
            };
          }
          if (name === COLLECTION_NAMES.COMPANIES) {
            return {
              findOne: jest.fn(async () => ({ status: companyStatus })),
            };
          }
          return { findOne: jest.fn() };
        },
      },
    };

    const mockSettingsService = {
      resolveIntegrationSettings: jest.fn(async () => ({
        isEnabled: true,
        webhookSecret,
      })),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [HttpPipelineTestController, MercadoPagoWebhookController],
      providers: [
        Reflector,
        JwtAuthGuard,
        RolesGuard,
        RateLimiterGuard,
        { provide: getConnectionToken(), useValue: mockConnection },
        { provide: SettingsService, useValue: mockSettingsService },
        { provide: MercadoPagoPosService, useValue: mockMpPos },
        { provide: APP_PIPE, useClass: ZodValidationPipe },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    }).compile();

    const adapter = new FastifyAdapter({
      logger: false,
      requestIdHeader: 'x-request-id',
      genReqId: (req: {
        headers?: Record<string, string | string[] | undefined>;
      }) => {
        const incoming = req.headers?.['x-request-id'];
        return typeof incoming === 'string' && incoming.trim().length > 0
          ? incoming.trim().slice(0, 64)
          : randomUUID();
      },
    });

    app = moduleRef.createNestApplication<NestFastifyApplication>(adapter);
    const fastify = app.getHttpAdapter().getInstance();
    fastify.addHook('onSend', async (request: any, reply: any) => {
      if (request?.id) {
        reply.header('x-request-id', String(request.id));
      }
    });
    app.setGlobalPrefix('api/v1');

    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  beforeEach(() => {
    RateLimiterGuard.resetForTesting();
    invalidateCompanyStatusCache(companyId.toString());
    companyStatus = 'ACTIVE';
    webhookSecret = 'mp_http_secret_999';
    mockMpPos.processWebhookPayment.mockClear();
  });

  afterAll(async () => {
    invalidateCompanyStatusCache(companyId.toString());
    await app.close();
  });

  it('debe generar y propagar X-Request-Id y validar DTOs con ZodValidationPipe -> AllExceptionsFilter', async () => {
    const pingRes = await app.inject({
      method: 'GET',
      url: '/api/v1/pipeline-test/ping',
    });
    expect(pingRes.statusCode).toBe(200);
    expect(typeof pingRes.headers['x-request-id']).toBe('string');
    expect(String(pingRes.headers['x-request-id']).length).toBeGreaterThan(8);

    const invalidRes = await app.inject({
      method: 'POST',
      url: '/api/v1/pipeline-test/orders',
      headers: { 'x-request-id': 'custom-req-400' },
      payload: { amount: -10 },
    });
    expect(invalidRes.statusCode).toBe(400);
    expect(invalidRes.headers['x-request-id']).toBe('custom-req-400');
    const body = invalidRes.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.requestId).toBe('custom-req-400');
  });

  it('debe autenticar vía X-API-Key, aplicar RolesGuard y bloquear empresas SUSPENDIDAS con 403', async () => {
    const missingAuth = await app.inject({
      method: 'GET',
      url: '/api/v1/pipeline-test/protected-admin',
      headers: { 'x-api-key': 'invalid-key' },
    });
    expect(missingAuth.statusCode).toBe(401);

    const okAdmin = await app.inject({
      method: 'GET',
      url: '/api/v1/pipeline-test/protected-admin',
      headers: { 'x-api-key': validApiKey },
    });
    expect(okAdmin.statusCode).toBe(200);
    expect(okAdmin.json().companyId).toBe(companyId.toString());

    const forbiddenMaster = await app.inject({
      method: 'GET',
      url: '/api/v1/pipeline-test/protected-master',
      headers: { 'x-api-key': validApiKey },
    });
    expect(forbiddenMaster.statusCode).toBe(403);

    companyStatus = 'SUSPENDED';
    invalidateCompanyStatusCache(companyId.toString());
    const suspendedRes = await app.inject({
      method: 'GET',
      url: '/api/v1/pipeline-test/protected-admin',
      headers: { 'x-api-key': validApiKey },
    });
    expect(suspendedRes.statusCode).toBe(403);
    expect(suspendedRes.json().error.code).toBe('COMPANY_SUSPENDED');
  });

  it('debe limitar exceso de requests con RateLimiterGuard (HTTP 429 + Retry-After)', async () => {
    const r1 = await app.inject({
      method: 'GET',
      url: '/api/v1/pipeline-test/rate-limited',
    });
    const r2 = await app.inject({
      method: 'GET',
      url: '/api/v1/pipeline-test/rate-limited',
    });
    const r3 = await app.inject({
      method: 'GET',
      url: '/api/v1/pipeline-test/rate-limited',
    });

    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r3.statusCode).toBe(429);
    expect(r3.headers['retry-after']).toBeDefined();
    expect(r3.json().error.code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it('debe verificar HMAC en /api/v1/sales/mercadopago/webhook sobre Fastify HTTP real', async () => {
    const dataId = '55443322';
    const ts = '1732751111';
    const reqId = 'mp-req-http-1';
    const manifest = `id:${dataId};request-id:${reqId};ts:${ts};`;
    const validSig = createHmac('sha256', webhookSecret!)
      .update(manifest)
      .digest('hex');

    const badSig = await app.inject({
      method: 'POST',
      url: `/api/v1/sales/mercadopago/webhook?companyId=${companyId.toString()}`,
      headers: {
        'x-request-id': reqId,
        'x-signature': `ts=${ts},v1=tampered`,
      },
      payload: { type: 'payment', data: { id: dataId } },
    });
    expect(badSig.statusCode).toBe(401);

    const okWebhook = await app.inject({
      method: 'POST',
      url: `/api/v1/sales/mercadopago/webhook?companyId=${companyId.toString()}`,
      headers: {
        'x-request-id': reqId,
        'x-signature': `ts=${ts},v1=${validSig}`,
      },
      payload: { type: 'payment', data: { id: dataId } },
    });
    expect(okWebhook.statusCode).toBe(200);
    expect(okWebhook.json()).toMatchObject({ received: true, verified: true });
    expect(mockMpPos.processWebhookPayment).toHaveBeenCalledWith(
      dataId,
      companyId.toString(),
    );

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    webhookSecret = null;
    try {
      const noSecretProd = await app.inject({
        method: 'POST',
        url: `/api/v1/sales/mercadopago/webhook?companyId=${companyId.toString()}`,
        payload: { type: 'payment', data: { id: dataId } },
      });
      expect(noSecretProd.statusCode).toBe(401);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });
});
