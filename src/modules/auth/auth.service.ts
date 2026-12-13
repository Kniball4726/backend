import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';
import { InjectConnection } from '@nestjs/mongoose';
import * as bcrypt from 'bcryptjs';
import { Connection } from 'mongoose';
import {
  AuthenticatedUser,
  BranchName,
  UserRole,
} from '../../common/enums/role.enum';
import {
  hashRefreshToken,
  resolveJwtSecret,
  safeCompareStrings,
} from '../../common/helpers/crypto.helper';
import { assertCompanyIsActive } from '../../common/helpers/tenant.helper';
import { UsersService } from '../users/users.service';
import { ChangePasswordDto, LoginDto, RefreshTokenDto } from './dto/auth.dto';

const LOGIN_WINDOW_MS = 60_000;
const MAX_FAILED_LOGIN_ATTEMPTS = 8;
const MAX_TRACKED_KEYS = 2_000;
const DEV_ACCESS_SECRET = 'justimobile_dev_access_secret_key_2026_pos_crm';
const DEV_REFRESH_SECRET = 'justimobile_dev_refresh_secret_key_2026_pos_crm';

@Injectable()
export class AuthService {
  private static failedAttempts = new Map<
    string,
    { count: number; firstAttemptAt: number }
  >();

  constructor(
    private readonly usersService: UsersService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    @Optional() @InjectConnection() private readonly connection?: Connection,
  ) {}

  static resetRateLimitForTesting(): void {
    AuthService.failedAttempts.clear();
  }

  private async assertUserTenant(
    role: UserRole,
    companyId: string | null,
  ): Promise<void> {
    if (role === UserRole.MASTER) return;
    if (!companyId) {
      throw new ForbiddenException({
        code: 'TENANT_CONTEXT_REQUIRED',
        message: 'La cuenta no tiene una empresa válida asignada.',
      });
    }
    await assertCompanyIsActive(this.connection?.db, companyId);
  }

  private pruneExpiredFailedAttempts(now: number): void {
    if (AuthService.failedAttempts.size < MAX_TRACKED_KEYS) return;
    for (const [k, rec] of AuthService.failedAttempts.entries()) {
      if (now - rec.firstAttemptAt > LOGIN_WINDOW_MS) {
        AuthService.failedAttempts.delete(k);
      }
    }
  }

  private checkLoginRateLimit(key: string, label = 'la cuenta'): void {
    const now = Date.now();
    const record = AuthService.failedAttempts.get(key);
    if (!record) return;

    if (now - record.firstAttemptAt > LOGIN_WINDOW_MS) {
      AuthService.failedAttempts.delete(key);
      return;
    }

    if (record.count >= MAX_FAILED_LOGIN_ATTEMPTS) {
      const remainingSeconds = Math.max(
        1,
        Math.ceil((LOGIN_WINDOW_MS - (now - record.firstAttemptAt)) / 1000),
      );
      throw new HttpException(
        {
          code: 'TOO_MANY_LOGIN_ATTEMPTS',
          message: `Demasiados intentos fallidos de inicio de sesión para ${label}. Espere ${remainingSeconds} segundos antes de volver a intentar.`,
          details: {
            retryAfterSeconds: remainingSeconds,
            lockedUntil: new Date(record.firstAttemptAt + LOGIN_WINDOW_MS).toISOString(),
          },
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private recordFailedLogin(key: string): void {
    const now = Date.now();
    this.pruneExpiredFailedAttempts(now);
    const record = AuthService.failedAttempts.get(key);
    if (!record || now - record.firstAttemptAt > LOGIN_WINDOW_MS) {
      AuthService.failedAttempts.set(key, { count: 1, firstAttemptAt: now });
    } else {
      record.count += 1;
    }
  }

  async login(dto: LoginDto, clientIp?: string) {
    const emailKey = `email:${dto.email.toLowerCase().trim()}`;
    const ipKey = clientIp ? `ip:${clientIp.trim()}` : null;

    this.checkLoginRateLimit(emailKey, 'la cuenta');
    if (ipKey) {
      this.checkLoginRateLimit(ipKey, 'su dirección IP');
    }

    const user = await this.usersService.findByEmail(dto.email);
    if (!user || !user.isActive) {
      this.recordFailedLogin(emailKey);
      if (ipKey) this.recordFailedLogin(ipKey);
      throw new UnauthorizedException('Credenciales inválidas o cuenta inactiva');
    }

    const passwordValid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordValid) {
      this.recordFailedLogin(emailKey);
      if (ipKey) this.recordFailedLogin(ipKey);
      throw new UnauthorizedException('Credenciales inválidas');
    }

    AuthService.failedAttempts.delete(emailKey);
    if (ipKey) {
      AuthService.failedAttempts.delete(ipKey);
    }

    const branch = user.branch || BranchName.LOCALES;
    const companyId = user.companyId ? user.companyId.toString() : null;
    await this.assertUserTenant(user.role, companyId);

    const payload: AuthenticatedUser = {
      sub: user._id.toString(),
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      branch,
      companyId,
      companyName: user.companyName ?? null,
    };

    const tokens = await this.issueTokens(payload);
    const refreshTokenHash = hashRefreshToken(tokens.refreshToken);
    await this.usersService.updateRefreshTokenHash(payload.sub, refreshTokenHash);

    return {
      user: {
        id: payload.sub,
        email: payload.email,
        fullName: payload.fullName,
        role: payload.role,
        branch,
        companyId,
        companyName: payload.companyName ?? null,
      },
      ...tokens,
    };
  }

  async refreshTokens(dto: RefreshTokenDto) {
    const refreshSecret = resolveJwtSecret(
      this.configService,
      'JWT_REFRESH_SECRET',
      DEV_REFRESH_SECRET,
    );

    // 1. Verificar criptográficamente firma y expiración del JWT antes de consultar/rotar
    let decoded: AuthenticatedUser;
    try {
      decoded = await this.jwtService.verifyAsync<AuthenticatedUser>(
        dto.refreshToken,
        { secret: refreshSecret },
      );
    } catch {
      throw new UnauthorizedException('Refresh token inválido o expirado.');
    }

    if (!decoded?.sub || decoded.sub !== dto.userId) {
      throw new UnauthorizedException('Refresh token no corresponde al usuario.');
    }

    const user = await this.usersService.findById(dto.userId);
    if (!user || !user.isActive || !user.refreshTokenHash) {
      throw new UnauthorizedException('Sesión expirada. Inicia sesión nuevamente.');
    }

    // 2. Comparación íntegra de SHA-256 (sin truncamiento de 72 bytes de bcrypt)
    let matches = false;
    if (user.refreshTokenHash.startsWith('sha256:')) {
      matches = safeCompareStrings(
        hashRefreshToken(dto.refreshToken),
        user.refreshTokenHash,
      );
    } else {
      // Compatibilidad temporal con sesiones legadas (ya verificadas criptográficamente arriba)
      matches = await bcrypt.compare(dto.refreshToken, user.refreshTokenHash);
    }

    if (!matches) {
      throw new UnauthorizedException('Refresh token inválido o revocado.');
    }

    const companyId = user.companyId ? user.companyId.toString() : null;
    await this.assertUserTenant(user.role, companyId);

    const payload: AuthenticatedUser = {
      sub: user._id.toString(),
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      branch: user.branch || BranchName.LOCALES,
      companyId,
      companyName: user.companyName ?? null,
    };

    const tokens = await this.issueTokens(payload);
    const newRefreshHash = hashRefreshToken(tokens.refreshToken);
    await this.usersService.updateRefreshTokenHash(payload.sub, newRefreshHash);

    return tokens;
  }

  async logout(userId: string) {
    await this.usersService.updateRefreshTokenHash(userId, null);
    return { loggedOut: true };
  }

  async changePassword(userId: string, dto: ChangePasswordDto) {
    const user = await this.usersService.findById(userId);
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Usuario inactivo o no encontrado.');
    }

    const currentValid = await bcrypt.compare(
      dto.currentPassword,
      user.passwordHash,
    );
    if (!currentValid) {
      throw new UnauthorizedException('La contraseña actual es incorrecta.');
    }

    if (dto.currentPassword === dto.newPassword) {
      throw new BadRequestException(
        'La nueva contraseña debe ser distinta de la contraseña actual.',
      );
    }

    const branch = user.branch || BranchName.LOCALES;
    const companyId = user.companyId ? user.companyId.toString() : null;
    const newPasswordHash = await bcrypt.hash(dto.newPassword, 10);
    const payload: AuthenticatedUser = {
      sub: user._id.toString(),
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      branch,
      companyId,
      companyName: user.companyName ?? null,
    };

    const tokens = await this.issueTokens(payload);
    const newRefreshHash = hashRefreshToken(tokens.refreshToken);
    await this.usersService.updatePasswordHash(
      payload.sub,
      newPasswordHash,
      newRefreshHash,
    );

    return {
      updated: true,
      ...tokens,
    };
  }

  private async issueTokens(payload: AuthenticatedUser) {
    const accessSecret = resolveJwtSecret(
      this.configService,
      'JWT_ACCESS_SECRET',
      DEV_ACCESS_SECRET,
    );
    const refreshSecret = resolveJwtSecret(
      this.configService,
      'JWT_REFRESH_SECRET',
      DEV_REFRESH_SECRET,
    );

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: accessSecret,
        expiresIn: this.configService.get<string>(
          'JWT_ACCESS_EXPIRES_IN',
          '8h',
        ) as JwtSignOptions['expiresIn'],
      }),
      this.jwtService.signAsync(payload, {
        secret: refreshSecret,
        expiresIn: this.configService.get<string>(
          'JWT_REFRESH_EXPIRES_IN',
          '30d',
        ) as JwtSignOptions['expiresIn'],
      }),
    ]);

    return {
      accessToken,
      refreshToken,
    };
  }
}
