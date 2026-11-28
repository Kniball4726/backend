import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const LoginSchema = z.object({
  email: z.string().email('Correo electrónico inválido').toLowerCase(),
  password: z.string().min(1, 'Contraseña obligatoria'),
});

export class LoginDto extends createZodDto(LoginSchema) {}

export const RefreshTokenSchema = z.object({
  userId: z.string().min(1, 'ID de usuario requerido'),
  refreshToken: z.string().min(1, 'Refresh token requerido'),
});

export class RefreshTokenDto extends createZodDto(RefreshTokenSchema) {}

export const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Contraseña actual obligatoria'),
  newPassword: z
    .string()
    .min(8, 'La nueva contraseña debe tener al menos 8 caracteres')
    .max(100, 'Contraseña demasiado larga'),
});

export class ChangePasswordDto extends createZodDto(ChangePasswordSchema) {}
