import { Types } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import { UpdateSystemSettingsDto } from '../dto/master.dto';

export interface MercadoPagoSettings {
  isEnabled: boolean;
  isSandbox: boolean;
  publicKey: string | null;
  accessToken: string | null;
  webhookSecret: string | null;
  posId: string | null;
  userId: string | null;
  updatedAt: Date | null;
}

export interface AfipSettings {
  isEnabled: boolean;
  isProduction: boolean;
  cuit: string | null;
  puntoVenta: number | null;
  cert: string | null;
  privateKey: string | null;
  wsaaToken?: string | null;
  wsaaSign?: string | null;
  wsaaExpiresAt?: Date | null;
  defaultConcepto: number; // 1 = Productos, 2 = Servicios, 3 = Productos y Servicios
  defaultCbteTipo: number; // 6 = Factura B, 1 = Factura A, 11 = Factura C
  updatedAt: Date | null;
}

export interface GlobalSystemSettings {
  key: 'GLOBAL_CONFIG';
  businessName: string;
  receiptFooterText: string | null;
  maxCrmDiscountPercentage: number;
  defaultTaxRateBasisPoints: number;
  maintenanceMode: {
    posPaused: boolean;
    crmPaused: boolean;
    reason: string | null;
  };
  mercadoPago?: MercadoPagoSettings | null;
  afip?: AfipSettings | null;
  lastKillSwitchAt?: Date | null;
  updatedAt: Date;
}

export function createDefaultGlobalSettings(
  now: Date = new Date(),
): GlobalSystemSettings {
  return {
    key: 'GLOBAL_CONFIG',
    businessName: 'JustiMobile POS & CRM',
    receiptFooterText: '¡Gracias por su compra!',
    maxCrmDiscountPercentage: 100,
    defaultTaxRateBasisPoints: 1600,
    maintenanceMode: {
      posPaused: false,
      crmPaused: false,
      reason: null,
    },
    lastKillSwitchAt: null,
    updatedAt: now,
  };
}

export function buildUpdatedGlobalSettingsPayload(
  dto: UpdateSystemSettingsDto,
  current: GlobalSystemSettings,
  actor: AuthenticatedUser,
  now: Date,
) {
  const updatedPayload = {
    businessName: dto.businessName ?? current.businessName,
    receiptFooterText:
      dto.receiptFooterText !== undefined
        ? dto.receiptFooterText
        : current.receiptFooterText,
    maxCrmDiscountPercentage:
      dto.maxCrmDiscountPercentage ?? current.maxCrmDiscountPercentage,
    defaultTaxRateBasisPoints:
      dto.defaultTaxRateBasisPoints ?? current.defaultTaxRateBasisPoints,
    maintenanceMode: dto.maintenanceMode
      ? {
          posPaused: dto.maintenanceMode.posPaused,
          crmPaused: dto.maintenanceMode.crmPaused,
          reason: dto.maintenanceMode.reason ?? null,
        }
      : current.maintenanceMode,
    updatedByUserId: Types.ObjectId.isValid(actor.sub)
      ? new Types.ObjectId(actor.sub)
      : null,
    updatedAt: now,
  };

  const newSettings: GlobalSystemSettings = {
    key: 'GLOBAL_CONFIG',
    ...updatedPayload,
    mercadoPago: current.mercadoPago ?? null,
    afip: current.afip ?? null,
    lastKillSwitchAt: current.lastKillSwitchAt ?? null,
  };

  return { updatedPayload, newSettings };
}
