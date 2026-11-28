import { Connection, Types } from 'mongoose';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { SettingsService } from '../../master/services/settings.service';
import { CreateQrOrderParams } from '../domain/mercadopago.types';

export async function resolveBrandDescriptor(
  connection: Connection | undefined,
  settingsService: SettingsService,
  companyId?: string | null,
): Promise<{
  brandName: string;
  statementDescriptor: string;
}> {
  let brandName = 'JustiMobile';
  if (connection?.db) {
    try {
      if (companyId && Types.ObjectId.isValid(companyId)) {
        const company = await connection.db
          .collection(COLLECTION_NAMES.COMPANIES)
          .findOne(
            { _id: new Types.ObjectId(companyId) },
            { projection: { name: 1, legalName: 1 } },
          );
        if (company?.name) brandName = String(company.name);
      } else if (typeof settingsService.getSettings === 'function') {
        const settings = await settingsService.getSettings();
        if (settings?.businessName) brandName = settings.businessName;
      }
    } catch {
      // Fallback a marca por defecto
    }
  }

  const statementDescriptor =
    brandName
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Za-z0-9 ]/g, '')
      .trim()
      .toUpperCase()
      .slice(0, 13) || 'JUSTIMOBILE';

  return { brandName, statementDescriptor };
}

export function buildPreferencePayload(
  params: CreateQrOrderParams,
  brandName: string,
  statementDescriptor: string,
  notificationUrl: string,
) {
  return {
    items: [
      {
        title: params.title || `Compra ${brandName}`,
        quantity: 1,
        currency_id: 'ARS',
        unit_price: Number(params.totalPesos.toFixed(2)),
      },
    ],
    external_reference: params.externalReference,
    statement_descriptor: statementDescriptor,
    notification_url: notificationUrl,
    metadata: {
      branch: params.cashierBranch || 'LOCALES',
      cashier: params.cashierName || 'Operador POS',
      companyId: params.companyId || null,
    },
  };
}
