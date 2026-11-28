import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { ActiveDiscount, DiscountHistoryItem } from '../schemas/customer.schema';

export interface MasterCrmRuleSettings {
  maxCrmDiscountPercentage: number;
  maintenanceMode?: {
    crmPaused?: boolean;
    reason?: string | null;
  };
}

export interface MutableCustomerDiscountTarget {
  activeDiscount?: ActiveDiscount;
  discountHistory: DiscountHistoryItem[];
}

function toOptionalObjectId(id: string): Types.ObjectId | null {
  return Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : null;
}

export function assertMasterCrmRules(
  settings: MasterCrmRuleSettings,
  discountPercentage: number,
): void {
  if (settings.maintenanceMode?.crmPaused) {
    throw new ServiceUnavailableException({
      code: 'CRM_PAUSED_BY_MASTER',
      message:
        settings.maintenanceMode.reason ||
        'El módulo CRM se encuentra temporalmente en mantenimiento por disposición del usuario MASTER.',
    });
  }
  if (discountPercentage > settings.maxCrmDiscountPercentage) {
    throw new BadRequestException({
      code: 'MAX_CRM_DISCOUNT_EXCEEDED',
      message: `El descuento solicitado (${discountPercentage}%) supera el tope máximo permitido por configuración MASTER (${settings.maxCrmDiscountPercentage}%).`,
    });
  }
}

/**
 * Aplica un nuevo descuento in-place sobre un documento Customer antes de `.save()`,
 * marcando como REPLACED el último descuento ASSIGNED previo si seguía disponible.
 */
export function applyAssignedDiscountToCustomer(
  customerDoc: MutableCustomerDiscountTarget,
  params: {
    discountPercentage: number;
    crmUserId: string;
    now?: Date;
    forceAvailable?: boolean;
  },
): boolean {
  const now = params.now ?? new Date();
  const assignedByObjId = toOptionalObjectId(params.crmUserId);
  const isDiscountAvailable =
    params.forceAvailable ?? params.discountPercentage > 0;

  if (customerDoc.activeDiscount?.isAvailable) {
    const lastAssigned = [...customerDoc.discountHistory]
      .reverse()
      .find((h) => h.status === 'ASSIGNED');
    if (lastAssigned) {
      lastAssigned.status = 'REPLACED';
    }
  }

  customerDoc.activeDiscount = {
    isAvailable: isDiscountAvailable,
    percentage: params.discountPercentage,
    assignedAt: now,
    assignedByUserId: assignedByObjId,
    consumedAt: null,
    consumedInSaleNumber: null,
  };

  if (isDiscountAvailable) {
    customerDoc.discountHistory.push({
      percentage: params.discountPercentage,
      assignedByUserId: assignedByObjId,
      assignedAt: now,
      status: 'ASSIGNED',
      consumedAt: null,
      consumedInSaleNumber: null,
    });
  }

  return isDiscountAvailable;
}

export function buildNewCustomerDoc(params: {
  fullName: string;
  normalizedEmail: string;
  branch: 'LOCALES' | 'CARRERAS';
  dni?: string | null;
  taxId?: string | null;
  ivaCondition?:
    | 'CONSUMIDOR_FINAL'
    | 'MONOTRIBUTO'
    | 'RESPONSABLE_INSCRIPTO'
    | 'EXENTO';
  discountPercentage: number;
  crmUserId: string;
  now?: Date;
}) {
  const now = params.now ?? new Date();
  const assignedByObjId = toOptionalObjectId(params.crmUserId);
  const isDiscountAvailable = params.discountPercentage > 0;

  return {
    fullName: params.fullName,
    email: params.normalizedEmail,
    branch: params.branch,
    dni: params.dni?.trim() || null,
    taxId: params.taxId?.trim() || null,
    ivaCondition: params.ivaCondition ?? 'CONSUMIDOR_FINAL',
    activeDiscount: {
      isAvailable: isDiscountAvailable,
      percentage: params.discountPercentage,
      assignedAt: now,
      assignedByUserId: assignedByObjId,
      consumedAt: null,
      consumedInSaleNumber: null,
    },
    discountHistory: isDiscountAvailable
      ? [
          {
            percentage: params.discountPercentage,
            assignedByUserId: assignedByObjId,
            assignedAt: now,
            status: 'ASSIGNED' as const,
            consumedAt: null,
            consumedInSaleNumber: null,
          },
        ]
      : [],
    isActive: true,
  };
}
