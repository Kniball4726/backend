import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Connection, Types } from 'mongoose';

export type ConnectedMongoDb = NonNullable<Connection['db']>;

/**
 * Devuelve la instancia nativa de MongoDB validando que la conexión esté activa.
 */
export function getConnectedDb(connection?: Connection): ConnectedMongoDb {
  if (!connection?.db) {
    throw new ServiceUnavailableException('Base de datos no conectada');
  }
  return connection.db;
}

/**
 * Valida y convierte una cadena en ObjectId de MongoDB, lanzando BadRequestException si es inválida.
 */
export function parseObjectIdOrThrow(
  id: string,
  errorMessage = 'Identificador inválido',
): Types.ObjectId {
  if (!Types.ObjectId.isValid(id)) {
    throw new BadRequestException(errorMessage);
  }
  return new Types.ObjectId(id);
}

/**
 * Escapa metacaracteres de expresión regular para búsquedas seguras con $regex.
 */
export function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
