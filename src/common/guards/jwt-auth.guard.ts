import {
  BadRequestException,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { AuthGuard } from '@nestjs/passport';
import { createHash } from 'crypto';
import { Connection, Types } from 'mongoose';
import { COLLECTION_NAMES } from '../../database/json-schemas/collections.json-schema';
import { SettingsService } from '../../modules/master/services/settings.service';
import {
  ApiKeyScope,
  AuthenticatedUser,
  UserRole,
} from '../enums/role.enum';
import { assertCompanyIsActive } from '../helpers/tenant.helper';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(@InjectConnection() private readonly connection: Connection) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      user?: AuthenticatedUser;
      id?: string;
    }>();

    const rawApiKeyHeader = request.headers['x-api-key'];
    const apiKey = Array.isArray(rawApiKeyHeader)
      ? rawApiKeyHeader[0]
      : rawApiKeyHeader;

    // Si la petición viene de una aplicación externa con X-API-Key
    if (apiKey && apiKey.trim().length > 0) {
      const keyHash = createHash('sha256')
        .update(apiKey.trim())
        .digest('hex');

      const db = this.connection.db;
      if (!db) {
        throw new UnauthorizedException('Base de datos no disponible');
      }

      const now = new Date();
      const apiKeyDoc = await db
        .collection(COLLECTION_NAMES.API_KEYS)
        .findOneAndUpdate(
          {
            keyHash,
            isActive: true,
            $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
          },
          { $set: { lastUsedAt: now } },
          { returnDocument: 'after' },
        );

      if (!apiKeyDoc) {
        throw new UnauthorizedException(
          'API Key inválida, revocada o expirada',
        );
      }

      request.user = {
        sub: apiKeyDoc.createdByUserId.toString(),
        email: `apikey+${apiKeyDoc.keyPrefix}@justimobile.external`,
        fullName: `API Key: ${apiKeyDoc.name as string}`,
        role: UserRole.ADMIN,
        companyId: apiKeyDoc.companyId
          ? String(apiKeyDoc.companyId.toString())
          : null,
        isApiKey: true,
        apiKeyPrefix: apiKeyDoc.keyPrefix as string,
        scopes: (apiKeyDoc.scopes as ApiKeyScope[]) || [],
        requestId: request.id,
      };

      if (!request.user.companyId || !Types.ObjectId.isValid(request.user.companyId)) {
        throw new ForbiddenException(
          'La API Key no tiene una empresa válida asignada.',
        );
      }
      await assertCompanyIsActive(db, request.user.companyId);

      return true;
    }

    // Autenticación estándar JWT Bearer para clientes móviles/web
    const activated = (await super.canActivate(context)) as boolean;
    if (activated && request.user) {
      if (request.user.role === UserRole.MASTER && !request.user.isApiKey) {
        const rawHeaderCompany = request.headers['x-company-id'];
        const headerCompanyId = Array.isArray(rawHeaderCompany)
          ? rawHeaderCompany[0]
          : rawHeaderCompany;
        if (headerCompanyId?.trim()) {
          const targetCompanyId = headerCompanyId.trim();
          if (!Types.ObjectId.isValid(targetCompanyId)) {
            throw new BadRequestException(
              'X-Company-Id debe contener un identificador de empresa válido.',
            );
          }
          const db = this.connection.db;
          if (!db) {
            throw new ServiceUnavailableException(
              'No se pudo validar la empresa seleccionada.',
            );
          }
          const company = await db
            .collection(COLLECTION_NAMES.COMPANIES)
            .findOne({ _id: new Types.ObjectId(targetCompanyId) });
          if (!company) {
            throw new ForbiddenException(
              'La empresa seleccionada no existe o no está disponible.',
            );
          }
          await assertCompanyIsActive(db, targetCompanyId);
          request.user = {
            ...request.user,
            companyId: targetCompanyId,
            companyName: typeof company.name === 'string' ? company.name : null,
          };
        }
        request.user = { ...request.user, requestId: request.id };
      } else {
        request.user = { ...request.user, requestId: request.id };
        if (!request.user.companyId || !Types.ObjectId.isValid(request.user.companyId)) {
          throw new ForbiddenException({
            code: 'TENANT_CONTEXT_REQUIRED',
            message: 'La cuenta no tiene una empresa válida asignada.',
          });
        }
        const killSwitchSec = SettingsService.getLastKillSwitchTimestampSec();
        if (
          killSwitchSec > 0 &&
          request.user.iat &&
          request.user.iat <= killSwitchSec
        ) {
          throw new UnauthorizedException(
            'Sesión revocada inmediatamente por Kill-Switch de seguridad MASTER.',
          );
        }
        await assertCompanyIsActive(this.connection?.db, request.user.companyId);
      }
    }

    return activated;
  }
}
