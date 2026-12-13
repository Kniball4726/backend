# JustiMobile POS + CRM API

Backend de **JustiMobile**, construido con NestJS 11, Fastify 5, MongoDB/Mongoose y validación Zod. Expone una API REST para gestión comercial, CRM, inventario, tesorería, facturación electrónica AFIP/ARCA, pagos con Mercado Pago y administración multiempresa.

La API utiliza una estrategia **DB-First**: los esquemas `$jsonSchema`, índices y datos iniciales se aprovisionan directamente en MongoDB. También incluye aislamiento por tenant, autenticación JWT, API Keys con scopes, auditoría, webhooks, idempotencia de ventas y soporte para servir una SPA/PWA compilada.

## Índice

- [Características](#características)
- [Stack tecnológico](#stack-tecnológico)
- [Arquitectura](#arquitectura)
- [Requisitos](#requisitos)
- [Instalación](#instalación)
- [Configuración](#configuración)
- [Ejecución](#ejecución)
- [Base de datos](#base-de-datos)
- [API](#api)
- [Autenticación y autorización](#autenticación-y-autorización)
- [Integraciones](#integraciones)
- [Pruebas y calidad](#pruebas-y-calidad)
- [Despliegue](#despliegue)
- [Estructura del proyecto](#estructura-del-proyecto)
- [Solución de problemas](#solución-de-problemas)

## Características

- POS móvil con vista previa de ventas, descuentos, pagos múltiples y clave de idempotencia.
- Control transaccional de stock y ventas con MongoDB.
- CRM de clientes, búsquedas y descuentos de uso único.
- Catálogo de categorías y productos con sincronización delta para clientes móviles.
- Gestión de cajas, aperturas, cierres, movimientos y conciliación de tesorería.
- Gestión de sucursales `LOCALES` y `CARRERAS`.
- Facturación electrónica AFIP/ARCA en homologación o producción, incluyendo notas de crédito.
- Cobros por QR de Mercado Pago y procesamiento de webhooks.
- Administración de múltiples empresas con configuración aislada por tenant.
- Usuarios con roles `MASTER`, `ADMIN`, `CRM` y `CASHIER`.
- API Keys externas con scopes por dominio.
- Auditoría de operaciones sensibles y webhooks configurables.
- Kill-switch para revocar todas las sesiones móviles.
- Health check con verificación real de MongoDB.
- OpenAPI/Swagger, colección Postman, CORS, Helmet, compresión y logs HTTP JSON.

## Stack tecnológico

| Área | Tecnología |
| --- | --- |
| Runtime | Node.js 24.9+ |
| Framework | NestJS 11 |
| HTTP server | Fastify 5 |
| Base de datos | MongoDB Atlas / MongoDB con Mongoose 9 |
| Validación | Zod 4 y `nestjs-zod` |
| Autenticación | JWT, Passport y refresh tokens rotativos |
| Seguridad | bcrypt, AES-256-GCM, Helmet, CORS, rate limiting |
| Documentación | Swagger/OpenAPI |
| Testing | Jest 30 y ts-jest |
| Lenguaje | TypeScript 5.6, objetivo ES2022 |

## Arquitectura

```text
Cliente móvil / web / integración externa
                  |
                  v
        Fastify + NestJS
                  |
     Guards -> Interceptors -> Pipes
                  |
       Controllers / DTOs Zod
                  |
        Services por dominio
                  |
      MongoDB + $jsonSchema
```

La aplicación usa:

- [`AppModule`](./src/app.module.ts) para registrar módulos y providers globales.
- [`TenantContextInterceptor`](./src/common/interceptors/tenant-context.interceptor.ts) para propagar el contexto del tenant.
- [`ZodValidationPipe`](./src/app.module.ts) para validar entradas con DTOs Zod.
- [`AllExceptionsFilter`](./src/common/filters/all-exceptions.filter.ts) para respuestas de error consistentes.
- [`JwtAuthGuard`](./src/common/guards/jwt-auth.guard.ts) para JWT y API Keys.
- [`RolesGuard`](./src/common/guards/roles.guard.ts) para roles y scopes.
- [`DatabaseModule`](./src/database/database.module.ts) para conectar y aprovisionar MongoDB.

## Requisitos

- Node.js **24.9 o superior**.
- npm.
- Una instancia MongoDB accesible. Se recomienda MongoDB Atlas.
- Para AFIP: CUIT, certificado, clave privada y configuración de punto de venta.
- Para Mercado Pago: access token y webhook configurado.

## Instalación

Desde este directorio:

```bash
npm ci
```

Para actualizar dependencias de forma controlada:

```bash
npm install
```

## Configuración

Crear un archivo `.env` en la raíz de este backend.

> Nunca confirme secretos reales. El repositorio debe contener únicamente valores de ejemplo o variables vacías.

### Variables principales

| Variable | Obligatoria | Valor por defecto | Descripción |
| --- | --- | --- | --- |
| `MONGODB_URI` | Sí | — | URI de MongoDB. Debe incluir la base de datos, por ejemplo `mongodb+srv://.../ventas_pos`. |
| `NODE_ENV` | No | `development` | `development`, `test` o `production`. En producción exige secretos seguros. |
| `PORT` | No | `3000` | Puerto HTTP. |
| `ENV_FILE` | No | `.env` | Ruta alternativa al archivo de entorno. |
| `JWT_ACCESS_SECRET` | Producción | — | Secreto de acceso JWT de al menos 32 caracteres. |
| `JWT_REFRESH_SECRET` | Producción | — | Secreto de refresh token de al menos 32 caracteres. |
| `JWT_ACCESS_EXPIRES_IN` | No | `8h` | Duración del access token. |
| `JWT_REFRESH_EXPIRES_IN` | No | `30d` | Duración del refresh token. |
| `SECRETS_ENCRYPTION_KEY` | Producción | — | Clave AES-256-GCM para secretos de integraciones. |
| `CORS_ORIGINS` | No | vacío | Orígenes separados por comas. `*` permite todos. |
| `ENABLE_SWAGGER` | No | habilitado fuera de producción | En producción, debe ser `true` para habilitar `/docs`. |
| `STATIC_ROOT_PATH` | No | detección automática | Carpeta de una SPA/PWA compilada. |
| `DB_AUTO_PROVISION` | No | `false` | Ejecuta schemas e índices al iniciar solo en desarrollo; bloqueado en producción. |
| `DB_AUTO_SEED` | No | `false` | Ejecuta semillas al iniciar. |
| `MERCADOPAGO_WEBHOOK_URL` | No | URL de producción conocida | URL pública que Mercado Pago llamará. |

### Usuarios semilla

Los usuarios iniciales se crean con `db:seed` o `DB_AUTO_SEED=true`. Las contraseñas se leen de estas variables:

| Variable | Usuario |
| --- | --- |
| `SEED_MASTER_PASSWORD` | `glrd4726ml@gmail.com` |
| `SEED_ADMIN_PASSWORD` | `admin@justimobile.com` |
| `SEED_CRM_PASSWORD` | `gregory@justimobile.com` |
| `SEED_CASHIER_PASSWORD` | `daniel@justimobile.com` |

Si una contraseña no se informa al crear un usuario nuevo, el sistema genera una temporal y la muestra una sola vez en los logs. Las contraseñas existentes no se modifican salvo que se configure `SEED_MASTER_PASSWORD` para el usuario MASTER.

### Ejemplo mínimo

```dotenv
NODE_ENV=development
PORT=3000
MONGODB_URI=mongodb+srv://usuario:password@cluster.mongodb.net/ventas_pos

JWT_ACCESS_SECRET=cambiar-por-un-secreto-de-al-menos-32-caracteres
JWT_REFRESH_SECRET=cambiar-por-otro-secreto-de-al-menos-32-caracteres
SECRETS_ENCRYPTION_KEY=cambiar-por-una-clave-de-cifrado-segura

CORS_ORIGINS=http://localhost:5173,http://localhost:4200
DB_AUTO_PROVISION=true
DB_AUTO_SEED=false

SEED_MASTER_PASSWORD=cambiar-antes-de-usar
SEED_ADMIN_PASSWORD=cambiar-antes-de-usar
SEED_CRM_PASSWORD=cambiar-antes-de-usar
SEED_CASHIER_PASSWORD=cambiar-antes-de-usar
```

## Ejecución

### Desarrollo

```bash
npm run start:dev
```

### Depuración

```bash
npm run start:debug
```

### Producción

```bash
npm run build
npm run start:prod
```

La API se publica bajo:

- API: `http://localhost:3000/api/v1`
- Health: `http://localhost:3000/api/v1/health`
- Swagger: `http://localhost:3000/docs`

Si existe una aplicación móvil compilada en `apps/mobile/dist`, el backend intenta servirla como SPA/PWA. También puede indicarse una ruta con `STATIC_ROOT_PATH`.

## Base de datos

### Aprovisionamiento

El aprovisionamiento aplica colecciones con validadores `$jsonSchema` y índices estratégicos:

```bash
npm run db:provision
```

Para incluir usuarios y datos iniciales:

```bash
npm run db:seed
```

El arranque puede ejecutar el mismo proceso con `DB_AUTO_PROVISION=true` solo fuera de producción. En producción, el aprovisionamiento requiere un comando manual con `DATA_ENVIRONMENT=production` y `--confirm-production`, después de aplicar y validar el cambio en Sandbox. El seed adicional se controla con `DB_AUTO_SEED=true` únicamente fuera de producción.

```bash
# Producción: confirmar explícitamente el entorno antes de aplicar schemas/índices
DATA_ENVIRONMENT=production npm run db:provision -- --confirm-production
```

### Base de pruebas

El comando convierte una URI que termine en `/ventas_pos` a `/ventas_pos_test`, crea schemas, índices y semillas, y opcionalmente importa productos:

```bash
npm run db:provision-test
```

### Importación desde Excel

El importador busca `../ultratechrun.xlsx`, lee la hoja `Productos` y actualiza el catálogo:

```bash
npm run db:import-excel
```

Antes de importar, el comando verifica/actualiza schemas e índices.

### Colecciones

| Colección | Dominio |
| --- | --- |
| `users` | Usuarios, contraseñas, refresh tokens y roles |
| `companies` | Empresas, CUIT, estado y branding |
| `customers` | Clientes y descuentos CRM |
| `categories` | Categorías del catálogo |
| `products` | Productos, precios, stock y códigos |
| `inventory_movements` | Movimientos de inventario |
| `sales` | Ventas, pagos, idempotencia y facturación |
| `cash_registers` | Cajas y turnos |
| `cash_operations` | Movimientos de caja |
| `api_keys` | Claves externas, scopes y expiración |
| `system_settings` | Configuración global e integraciones |
| `webhooks` | Suscripciones a eventos |
| `audit_logs` | Auditoría de operaciones |

Los esquemas se encuentran en [`src/database/json-schemas`](./src/database/json-schemas), los índices en [`src/database/indexes`](./src/database/indexes) y el orquestador en [`src/database/db-provisioner.ts`](./src/database/db-provisioner.ts).

## API

Todos los endpoints, salvo los indicados, usan el prefijo `/api/v1`.

### Endpoints públicos

| Método | Ruta | Descripción |
| --- | --- | --- |
| `GET` | `/api/v1/health` | Estado del proceso y ping a MongoDB |
| `POST` | `/api/v1/auth/login` | Inicio de sesión |
| `POST` | `/api/v1/auth/refresh` | Rotación de refresh token |
| `GET` | `/api/v1/public/branding` | Branding público de la empresa |

### Autenticación

| Método | Ruta | Acceso |
| --- | --- | --- |
| `POST` | `/api/v1/auth/logout` | JWT |
| `POST` | `/api/v1/auth/change-password` | JWT |
| `GET` | `/api/v1/auth/me` | JWT |

### Empresas

| Método | Ruta | Acceso |
| --- | --- | --- |
| `GET` | `/api/v1/master/companies` | MASTER |
| `POST` | `/api/v1/master/companies` | MASTER |
| `GET` | `/api/v1/master/companies/:id` | MASTER |
| `PATCH` | `/api/v1/master/companies/:id` | MASTER |
| `PATCH` | `/api/v1/master/companies/:id/status` | MASTER |
| `POST` | `/api/v1/master/companies/branding` | MASTER |
| `POST` | `/api/v1/master/companies/:id/branding` | MASTER |

### Usuarios

| Método | Ruta | Acceso |
| --- | --- | --- |
| `GET` | `/api/v1/users` | ADMIN |
| `POST` | `/api/v1/users` | ADMIN |
| `PATCH` | `/api/v1/users/:id/branch` | ADMIN |
| `PATCH` | `/api/v1/users/:id/status` | ADMIN |
| `PATCH` | `/api/v1/users/:id/password` | ADMIN |
| `DELETE` | `/api/v1/users/:id` | ADMIN |

### Catálogo

| Método | Ruta | Acceso |
| --- | --- | --- |
| `GET` | `/api/v1/catalog/sync` | CASHIER, CRM, ADMIN |
| `GET` | `/api/v1/catalog/categories` | CASHIER, CRM, ADMIN |
| `POST` | `/api/v1/catalog/categories` | ADMIN |
| `PATCH` | `/api/v1/catalog/categories/:id` | ADMIN |
| `DELETE` | `/api/v1/catalog/categories/:id` | ADMIN |
| `GET` | `/api/v1/catalog/products` | CASHIER, CRM, ADMIN |
| `GET` | `/api/v1/catalog/products/barcode/:barcode` | CASHIER, ADMIN |
| `POST` | `/api/v1/catalog/products` | ADMIN |
| `PATCH` | `/api/v1/catalog/products/:id` | ADMIN |
| `DELETE` | `/api/v1/catalog/products/:id` | ADMIN |

### Inventario

| Método | Ruta | Acceso |
| --- | --- | --- |
| `POST` | `/api/v1/inventory/adjust` | ADMIN |
| `GET` | `/api/v1/inventory/products/:productId/movements` | ADMIN, CASHIER |

### CRM

| Método | Ruta | Acceso |
| --- | --- | --- |
| `GET` | `/api/v1/crm/customers/search` | CASHIER, CRM, ADMIN |
| `GET` | `/api/v1/crm/customers/:id` | CASHIER, CRM, ADMIN |
| `POST` | `/api/v1/crm/customers` | CRM, ADMIN |
| `PATCH` | `/api/v1/crm/customers/:id` | CRM, ADMIN |
| `PATCH` | `/api/v1/crm/customers/:id/discount` | CRM, ADMIN |
| `DELETE` | `/api/v1/crm/customers/:id` | CRM, ADMIN |

### Ventas

| Método | Ruta | Acceso |
| --- | --- | --- |
| `POST` | `/api/v1/sales/preview` | CASHIER |
| `POST` | `/api/v1/sales` | CASHIER |
| `GET` | `/api/v1/sales` | CASHIER, ADMIN |
| `GET` | `/api/v1/sales/receipt/:receiptNumber` | CASHIER, ADMIN |
| `POST` | `/api/v1/sales/:id/cancel` | ADMIN |
| `POST` | `/api/v1/sales/:id/afip/emit` | CASHIER, ADMIN |
| `POST` | `/api/v1/sales/:id/afip/credit-note` | ADMIN |
| `GET` | `/api/v1/sales/analytics/business-intelligence` | ADMIN |
| `POST` | `/api/v1/sales/mercadopago/create-qr-order` | CASHIER |
| `GET` | `/api/v1/sales/mercadopago/order-status/:externalReference` | CASHIER |
| `POST` | `/api/v1/sales/mercadopago/webhook` | Público |

Las ventas admiten `idempotencyKey`; una repetición con la misma clave devuelve el resultado previamente registrado.

### Tesorería

| Método | Ruta | Acceso |
| --- | --- | --- |
| `GET` | `/api/v1/treasury/registers` | CASHIER, ADMIN |
| `POST` | `/api/v1/treasury/registers/open` | CASHIER, ADMIN |
| `GET` | `/api/v1/treasury/registers/:id/summary` | CASHIER, ADMIN |
| `PATCH` | `/api/v1/treasury/registers/:id/close` | CASHIER, ADMIN |
| `GET` | `/api/v1/treasury/operations` | CASHIER, ADMIN |
| `POST` | `/api/v1/treasury/operations` | CASHIER |

### Administración MASTER

| Método | Ruta | Acceso |
| --- | --- | --- |
| `GET` | `/api/v1/master/settings` | MASTER |
| `PATCH` | `/api/v1/master/settings` | MASTER |
| `GET` | `/api/v1/master/integrations/mercadopago` | MASTER |
| `PATCH` | `/api/v1/master/integrations/mercadopago` | MASTER |
| `POST` | `/api/v1/master/integrations/mercadopago/test-connection` | MASTER |
| `GET` | `/api/v1/master/integrations/afip` | MASTER |
| `PATCH` | `/api/v1/master/integrations/afip` | MASTER |
| `POST` | `/api/v1/master/integrations/afip/test-connection` | MASTER |
| `POST` | `/api/v1/master/api-keys` | MASTER |
| `GET` | `/api/v1/master/api-keys` | MASTER |
| `PATCH` | `/api/v1/master/api-keys/:id/revoke` | MASTER |
| `POST` | `/api/v1/master/security/revoke-all-sessions` | MASTER |
| `POST` | `/api/v1/master/webhooks` | MASTER |
| `GET` | `/api/v1/master/webhooks` | MASTER |
| `DELETE` | `/api/v1/master/webhooks/:id` | MASTER |
| `POST` | `/api/v1/master/webhooks/:id/test` | MASTER |
| `GET` | `/api/v1/master/audit-logs` | MASTER |

La colección completa está disponible en [`JustiMobile_API.postman_collection.json`](./JustiMobile_API.postman_collection.json).

## Autenticación y autorización

### JWT

Enviar el access token:

```http
Authorization: Bearer <accessToken>
```

El refresh token se rota en cada renovación y su hash SHA-256 se conserva en la base de datos. El usuario MASTER puede seleccionar una empresa mediante:

```http
x-company-id: <objectId>
```

### API Keys

Las integraciones externas pueden autenticarse con:

```http
x-api-key: jmk_live_...
```

Los scopes disponibles son:

```text
*
crm:read          crm:write
catalog:read      catalog:write
inventory:read    inventory:write
sales:read        sales:write
treasury:read     treasury:write
```

Un scope `write` permite también la operación de lectura equivalente. Las API Keys no pueden acceder a endpoints exclusivos de MASTER.

### Seguridad aplicada

- Contraseñas con bcrypt.
- Secrets de integración cifrados con AES-256-GCM.
- Validación estricta de JWT en producción.
- Protección de login por cuenta e IP.
- Rate limiting en login, refresh y cambio de contraseña.
- Helmet y compresión.
- CORS configurable.
- Protección anti-SSRF para webhooks.
- Auditoría de acciones administrativas.
- Revocación inmediata de sesiones mediante kill-switch.
- Aislamiento de datos por `companyId`.

## Integraciones

### AFIP / ARCA

El módulo [`afip`](./src/modules/afip) implementa WSAA y WSFEv1:

- autenticación con certificado y clave privada;
- homologación o producción;
- factura A, B y C;
- notas de crédito;
- CAE, vencimiento y datos fiscales;
- cola por clave fiscal para evitar colisiones de numeración;
- caché de ticket WSAA;
- generación de QR fiscal.

La configuración se administra desde los endpoints MASTER y se guarda por empresa cuando corresponde.

### Mercado Pago

El módulo [`sales`](./src/modules/sales) permite:

- crear preferencias de checkout y órdenes QR;
- generar QR localmente como SVG Data URI;
- consultar estado de pagos;
- verificar webhook y consultar el pago real en Mercado Pago;
- mantener una caché corta de pagos aprobados.

Configurar `MERCADOPAGO_WEBHOOK_URL` con una URL pública HTTPS.

### Webhooks

Los eventos disponibles son:

- `sale.completed`
- `sale.cancelled`
- `customer.discount_assigned`

Los destinos deben utilizar HTTPS en producción. Las URLs privadas o locales son rechazadas.

## Pruebas y calidad

### Comandos

```bash
# Validación TypeScript
npm run typecheck

# Tests
npm test

# Tests en modo CI
npm run test:ci

# Cobertura
npm run test:cov

# Build
npm run build

# Formato
npm run format
```

La suite cubre, entre otros:

- autenticación y seguridad;
- pipeline HTTP y errores;
- ventas, idempotencia y transacciones;
- CRM y catálogo;
- tesorería;
- AFIP;
- Mercado Pago;
- administración, API Keys y webhooks;
- aprovisionamiento y semillas.

El workflow de GitHub Actions ejecuta `npm ci`, typecheck, tests, build y auditoría de dependencias de producción. Consulte [`.github/workflows/ci.yml`](./.github/workflows/ci.yml).

## Despliegue

1. Usar Node.js 22.
2. Configurar las variables de entorno de producción.
3. Definir secretos JWT y de cifrado de al menos 32 caracteres.
4. Configurar `MONGODB_URI` con el clúster Atlas correspondiente al entorno.
5. Ejecutar `npm ci`.
6. Ejecutar `npm run build`.
7. Ejecutar `npm run start:prod`.
8. Configurar `CORS_ORIGINS` con los dominios reales.
9. Configurar `ENABLE_SWAGGER=true` únicamente si Swagger debe estar disponible.
10. Configurar el health check en `/api/v1/health`.

En producción:

- `DB_AUTO_PROVISION=false` y `DB_AUTO_SEED=false` deben mantenerse en el servicio web.
- El arranque falla si `DB_AUTO_PROVISION=true`; usar el proceso manual confirmado para cambios DB-First.
- No habilitar seeds al arrancar. La operación de seed requiere un procedimiento administrativo aprobado.
- Los secretos de integraciones se cifran en reposo.
- El webhook de Mercado Pago debe ser una URL pública HTTPS.
- El backend escucha en `0.0.0.0`.

## Estructura del proyecto

```text
.
├── .github/workflows/ci.yml
├── certs/                    # Certificados/archivos relacionados con AFIP
├── src/
│   ├── app.module.ts         # Registro global de módulos
│   ├── main.ts               # Bootstrap, Swagger, CORS y seguridad
│   ├── health.controller.ts
│   ├── common/
│   │   ├── context/
│   │   ├── decorators/
│   │   ├── filters/
│   │   ├── guards/
│   │   ├── helpers/
│   │   └── interceptors/
│   ├── database/
│   │   ├── db-provisioner.ts
│   │   ├── cli-provision.ts
│   │   ├── cli-provision-test-db.ts
│   │   ├── cli-import-excel.ts
│   │   ├── indexes/
│   │   ├── json-schemas/
│   │   └── seeds/
│   └── modules/
│       ├── afip/
│       ├── auth/
│       ├── catalog/
│       ├── companies/
│       ├── crm/
│       ├── inventory/
│       ├── master/
│       ├── sales/
│       ├── treasury/
│       └── users/
├── JustiMobile_API.postman_collection.json
├── package.json
└── tsconfig.json
```

## Solución de problemas

### `MONGODB_URI` no configurado

Verificar que `.env` exista en la raíz del backend y que `MONGODB_URI` tenga una URI válida.

### Fallo de conexión a MongoDB

- confirmar usuario, contraseña y acceso de red en Atlas;
- verificar que la URI incluya la base;
- revisar el timeout de selección del servidor;
- comprobar que la IP esté permitida.

### Error de secretos en producción

Definir `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` y `SECRETS_ENCRYPTION_KEY` con valores distintos, aleatorios y de al menos 32 caracteres.

### Swagger no aparece

Fuera de producción Swagger está habilitado. En producción definir:

```dotenv
ENABLE_SWAGGER=true
```

### CORS rechazado

Agregar el origen exacto del cliente a `CORS_ORIGINS`, separado por comas. La API
también debe permitir los métodos HTTP utilizados por el cliente, incluido `PATCH`
para cerrar cajas:

```dotenv
CORS_ORIGINS=https://app.example.com,https://admin.example.com
```

### Webhook rechazado

En producción el destino debe ser HTTPS y no puede apuntar a localhost, redes privadas o direcciones locales.

### La importación Excel no encuentra el archivo

El archivo debe estar en `apps/ultratechrun.xlsx`, es decir, un nivel arriba de este backend, y la hoja debe llamarse `Productos`.

## Licencia

Este proyecto está marcado como privado y no utiliza una licencia de código abierto.
