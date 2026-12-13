import fastifyCompress from '@fastify/compress';
import fastifyHelmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { cleanupOpenApiDoc } from 'nestjs-zod';
import { join } from 'path';
import { AppModule } from './app.module';

async function bootstrap() {
  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      logger: false,
      trustProxy: true,
      requestIdHeader: 'x-request-id',
      genReqId: (req: {
        headers?: Record<string, string | string[] | undefined>;
      }) => {
        const incoming = req.headers?.['x-request-id'];
        return typeof incoming === 'string' && incoming.trim().length > 0
          ? incoming.trim().slice(0, 64)
          : randomUUID();
      },
    }),
  );

  // Propagar X-Request-Id y emitir log JSON estructurado de latencia HTTP
  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook('onRequest', async (request: any) => {
    request.__startTimeMs = Date.now();
  });
  fastify.addHook('onSend', async (request: any, reply: any) => {
    if (request?.id) {
      reply.header('x-request-id', String(request.id));
    }
  });
  fastify.addHook('onResponse', async (request: any, reply: any) => {
    const path = String(request?.url || '');
    if (path.endsWith('/health')) return;
    const durationMs =
      typeof request?.__startTimeMs === 'number'
        ? Date.now() - request.__startTimeMs
        : null;
    logger.log(
      JSON.stringify({
        level: 'info',
        requestId: request?.id || null,
        method: request?.method,
        path,
        status: reply?.statusCode,
        durationMs,
        companyId: request?.user?.companyId ?? null,
      }),
    );
  });

  const configService = app.get(ConfigService);
  const isProd = configService.get<string>('NODE_ENV') === 'production';

  // Seguridad y compresión Mobile-First
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: isProd
      ? {
          directives: {
            defaultSrc: ["'self'"],
            imgSrc: ["'self'", 'data:', 'https:', 'blob:'],
            styleSrc: ["'self'", "'unsafe-inline'", 'https:'],
            scriptSrc: ["'self'", "'unsafe-inline'"],
            fontSrc: ["'self'", 'data:', 'https:'],
            connectSrc: ["'self'", 'https:', 'wss:'],
            workerSrc: ["'self'", 'blob:'],
            manifestSrc: ["'self'"],
          },
        }
      : false,
  });
  await app.register(fastifyCompress, {
    encodings: ['gzip', 'deflate'],
  });

  // Servir frontend compilado (SPA / PWA) si existe el directorio dist de mobile
  const customStaticRoot = configService.get<string>('STATIC_ROOT_PATH');
  const candidateStaticRoots = [
    customStaticRoot,
    join(process.cwd(), 'apps/mobile/dist'),
    join(process.cwd(), '../mobile/dist'),
    join(__dirname, '../../mobile/dist'),
    join(__dirname, '../../../apps/mobile/dist'),
  ].filter((p): p is string => Boolean(p && existsSync(p)));

  const staticRoot = candidateStaticRoots[0];
  if (staticRoot) {
    logger.log(`Sirviendo aplicación SPA/PWA desde: ${staticRoot}`);
    await app.register(fastifyStatic, {
      root: staticRoot,
      prefix: '/',
      wildcard: false,
    });

    // Fallback SPA: las rutas del frontend se resuelven hacia index.html
    fastify.setNotFoundHandler((request: any, reply: any) => {
      const url = String(request.raw?.url || request.url || '');
      if (
        url.startsWith('/api/') ||
        url.startsWith('/docs') ||
        url === '/api' ||
        url === '/docs'
      ) {
        return reply.status(404).send({
          statusCode: 404,
          error: 'Not Found',
          message: `Ruta ${request.method} ${url} no encontrada`,
        });
      }
      return reply.sendFile('index.html');
    });
  }

  const rawCorsOrigins = configService.get<string>('CORS_ORIGINS', '');
  const allowedOrigins = rawCorsOrigins
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.enableCors({
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
    origin: (origin, callback) => {
      // Permitir requests server-to-server / healthchecks / curl sin Origin
      if (!origin) return callback(null, true);
      if (!isProd && allowedOrigins.length === 0) return callback(null, true);
      if (allowedOrigins.includes(origin) || allowedOrigins.includes('*')) {
        return callback(null, true);
      }
      // En producción, si CORS_ORIGINS no fue definido aún, permitir dominios propios conocidos de despliegue
      if (
        allowedOrigins.length === 0 &&
        /^https:\/\/[a-z0-9-]+(\.vercel\.app|\.onrender\.com)$/i.test(origin)
      ) {
        return callback(null, true);
      }
      return callback(new Error(`Origen CORS no permitido: ${origin}`), false);
    },
    credentials: true,
  });

  app.setGlobalPrefix('api/v1');

  const enableSwagger =
    !isProd || configService.get<string>('ENABLE_SWAGGER') === 'true';

  if (enableSwagger) {
    // Contrato OpenAPI / Swagger para el equipo o cliente móvil
    const swaggerConfig = new DocumentBuilder()
      .setTitle('JustiMobile POS + CRM API')
      .setDescription(
        'API Backend DB-First (MongoDB Atlas $jsonSchema + Transacciones ACID) y Mobile-First (Fastify + Sincronización Delta + Idempotencia + Descuentos CRM de 1 uso)',
      )
      .setVersion('1.0.0')
      .addBearerAuth()
      .addApiKey(
        {
          type: 'apiKey',
          name: 'x-api-key',
          in: 'header',
          description:
            'Clave API externa (jmk_live_...) creada por el usuario MASTER',
        },
        'x-api-key',
      )
      .build();

    const document = cleanupOpenApiDoc(
      SwaggerModule.createDocument(app, swaggerConfig),
    );
    SwaggerModule.setup('docs', app, document);
  }

  const port = Number(configService.get('PORT', 3000)) || 3000;

  await app.listen(port, '0.0.0.0');
  logger.log(`API ejecutándose en: http://localhost:${port}/api/v1`);
  if (enableSwagger) {
    logger.log(`Documentación Swagger OpenAPI en: http://localhost:${port}/docs`);
  }
}

bootstrap();
