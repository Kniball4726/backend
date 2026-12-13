import { Logger } from '@nestjs/common';
import { Connection, Types } from 'mongoose';
import {
  decryptSecret,
  encryptSecret,
} from '../../../common/helpers/crypto.helper';
import { COLLECTION_NAMES } from '../../../database/json-schemas/constants';
import { AfipSettings, SettingsService } from '../../master/services/settings.service';
import { WsaaAccessTicket } from '../builders/afip-wsaa-cms.helper';

const TA_SAFETY_MARGIN_MS = 5 * 60 * 1000; // Renovar 5 min antes de vencer

/**
 * Devuelve el Ticket de Acceso WSAA cacheado si aún tiene más de 5 minutos de vigencia.
 */
export function getCachedWsaaTicket(
  afip: AfipSettings,
  nowMs: number = Date.now(),
  companyId?: string | null,
): WsaaAccessTicket | null {
  if (!afip.wsaaToken || !afip.wsaaSign || !afip.wsaaExpiresAt) {
    return null;
  }
  const expMs = new Date(afip.wsaaExpiresAt).getTime();
  if (Number.isNaN(expMs) || expMs - nowMs <= TA_SAFETY_MARGIN_MS) {
    return null;
  }
  const token = decryptSecret(afip.wsaaToken, companyId);
  const sign = decryptSecret(afip.wsaaSign, companyId);
  if (!token || !sign) return null;
  return {
    token,
    sign,
    expiresAt: new Date(expMs),
  };
}

/**
 * Persiste el Ticket de Acceso WSAA (token, sign cifrados y expiración) en caché de MongoDB.
 */
export async function persistWsaaTicket(params: {
  connection?: Connection;
  settingsService?: SettingsService;
  logger: Logger;
  ticket: WsaaAccessTicket;
  companyId?: string | null;
}): Promise<void> {
  const { connection, settingsService, logger, ticket, companyId } = params;
  const db = connection?.db;
  if (!db) return;

  const updateFields = {
    'afip.wsaaToken': encryptSecret(ticket.token, companyId),
    'afip.wsaaSign': encryptSecret(ticket.sign, companyId),
    'afip.wsaaExpiresAt': ticket.expiresAt,
  };

  try {
    let updatedCompany = false;
    let isNonDefaultCompany = false;
    let isDefaultCompany = false;
    if (companyId !== undefined && companyId !== null) {
      if (!Types.ObjectId.isValid(companyId)) {
        throw new Error('El ID de empresa para el ticket WSAA no es válido.');
      }
      const companyObjectId = new Types.ObjectId(companyId);
      const companyDoc = await db
        .collection(COLLECTION_NAMES.COMPANIES)
        .findOne({ _id: companyObjectId });
      if (!companyDoc) {
        throw new Error('La empresa del ticket WSAA ya no existe.');
      }
      if (companyDoc) {
        isNonDefaultCompany = !companyDoc.isDefault;
        isDefaultCompany = Boolean(companyDoc.isDefault);
      }
      if (companyDoc?.afip) {
        await db
          .collection(COLLECTION_NAMES.COMPANIES)
          .updateOne({ _id: companyObjectId }, { $set: updateFields });
        updatedCompany = true;
        if (companyDoc.isDefault) {
          await db
            .collection(COLLECTION_NAMES.SYSTEM_SETTINGS)
            .updateOne({ key: 'GLOBAL_CONFIG' }, { $set: updateFields });
        }
      }
    }

    if (
      !updatedCompany &&
      !isNonDefaultCompany &&
      (companyId === undefined || companyId === null || isDefaultCompany)
    ) {
      await db
        .collection(COLLECTION_NAMES.SYSTEM_SETTINGS)
        .updateOne({ key: 'GLOBAL_CONFIG' }, { $set: updateFields });
    }

    if (
      settingsService &&
      typeof settingsService.getSettings === 'function'
    ) {
      await settingsService.getSettings(true);
    }
  } catch (err) {
    logger.warn(
      `No se pudo persistir el Ticket WSAA en caché DB (continuando con el ticket en memoria): ${
        err instanceof Error ? err.message : err
      }`,
    );
  }
}
