import { Logger } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { Db, ObjectId } from 'mongodb';
import { COLLECTION_NAMES } from '../json-schemas/constants';

interface SeedUserDef {
  email: string;
  fullName: string;
  role: 'MASTER' | 'ADMIN' | 'CRM' | 'CASHIER';
  /** Variable de entorno con la contraseña (nunca se escribe en el código). */
  passwordEnv: string;
}

const SEED_USERS: SeedUserDef[] = [
  {
    email: 'glrd4726ml@gmail.com',
    fullName: 'Master System Owner',
    role: 'MASTER',
    passwordEnv: 'SEED_MASTER_PASSWORD',
  },
  {
    email: 'admin@justimobile.com',
    fullName: 'Administrador General',
    role: 'ADMIN',
    passwordEnv: 'SEED_ADMIN_PASSWORD',
  },
  {
    email: 'gregory@justimobile.com',
    fullName: 'Gregory (CRM)',
    role: 'CRM',
    passwordEnv: 'SEED_CRM_PASSWORD',
  },
  {
    email: 'daniel@justimobile.com',
    fullName: 'Daniel (Cajero)',
    role: 'CASHIER',
    passwordEnv: 'SEED_CASHIER_PASSWORD',
  },
];

/**
 * Crea o actualiza un usuario semilla.
 * - Si `passwordEnv` está definida: la contraseña se (re)aplica en cada ejecución.
 * - Si no está definida: no se toca la contraseña de usuarios existentes; a un usuario
 *   nuevo se le asigna una contraseña temporal aleatoria que se informa UNA sola vez en el log.
 */
async function upsertSeedUser(
  usersCol: ReturnType<Db['collection']>,
  def: SeedUserDef,
  now: Date,
  logger: Logger,
): Promise<void> {
  const configured = process.env[def.passwordEnv]?.trim();
  const plain = configured || randomBytes(12).toString('base64url');
  const passwordHash = await bcrypt.hash(plain, 10);

  // Igual que antes: solo el MASTER fuerza rol/estado en cada ejecución;
  // el resto únicamente en el alta (no se reactivan usuarios desactivados).
  const isMaster = def.role === 'MASTER';
  const set: Record<string, unknown> = {
    branch: 'LOCALES',
    updatedAt: now,
    ...(isMaster ? { role: def.role, isActive: true } : {}),
  };
  const setOnInsert: Record<string, unknown> = {
    _id: new ObjectId(),
    email: def.email,
    fullName: def.fullName,
    refreshTokenHash: null,
    createdAt: now,
    ...(isMaster ? {} : { role: def.role, isActive: true }),
  };
  if (configured) {
    set.passwordHash = passwordHash;
  } else {
    setOnInsert.passwordHash = passwordHash;
  }

  const result = await usersCol.updateOne(
    { email: def.email },
    { $setOnInsert: setOnInsert, $set: set },
    { upsert: true },
  );

  if (result.upsertedCount > 0 && !configured) {
    logger.warn(
      `[Seed] ${def.role} ${def.email} creado con contraseña TEMPORAL (cámbiala o define ${def.passwordEnv}): ${plain}`,
    );
  }
}

export async function seedUsersAndMasterSettings(
  db: Db,
  logger: Logger,
): Promise<{ crmUserId: ObjectId }> {
  const now = new Date();
  const usersCol = db.collection(COLLECTION_NAMES.USERS);

  await usersCol.deleteMany({
    email: { $in: ['crm@justimobile.com', 'caja@justimobile.com'] },
  });

  for (const def of SEED_USERS) {
    await upsertSeedUser(usersCol, def, now, logger);
  }

  const gregoryDoc = await usersCol.findOne({
    email: 'gregory@justimobile.com',
  });
  const crmUserId = gregoryDoc ? gregoryDoc._id : new ObjectId();

  const settingsCol = db.collection(COLLECTION_NAMES.SYSTEM_SETTINGS);
  await settingsCol.updateOne(
    { key: 'GLOBAL_CONFIG' },
    {
      $setOnInsert: {
        _id: new ObjectId(),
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
        updatedByUserId: null,
        createdAt: now,
        updatedAt: now,
      },
    },
    { upsert: true },
  );

  logger.log(
    '[Seed] Usuarios verificados: glrd4726ml@gmail.com (MASTER), admin@justimobile.com (ADMIN), gregory@justimobile.com (CRM), daniel@justimobile.com (CASHIER)',
  );

  // Semilla de Caja inicial solo en el primer aprovisionamiento si la colección está vacía
  const registersCol = db.collection(COLLECTION_NAMES.CASH_REGISTERS);
  await registersCol.updateMany(
    { branch: { $nin: ['LOCALES', 'CARRERAS'] } },
    { $set: { branch: 'LOCALES' } },
  );
  await db
    .collection(COLLECTION_NAMES.CASH_OPERATIONS)
    .updateMany(
      { branch: { $nin: ['LOCALES', 'CARRERAS'] } },
      { $set: { branch: 'LOCALES' } },
    );

  const danielDoc = await usersCol.findOne({ email: 'daniel@justimobile.com' });
  const danielUserId = danielDoc ? danielDoc._id : new ObjectId();

  const totalRegisters = await registersCol.countDocuments();
  if (totalRegisters === 0) {
    await registersCol.insertOne({
      _id: new ObjectId(),
      userId: danielUserId,
      userFullName: 'Daniel (Cajero)',
      branch: 'LOCALES',
      boxType: 'Ventas Sucursal',
      status: 'ABIERTA',
      initialBalanceCents: 0,
      currentBalanceCents: 0,
      observations: 'Apertura inicial turno LOCALES',
      openedAt: now,
      closedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    logger.log('[Seed] Caja inicial "Ventas Sucursal" creada en sucursal LOCALES.');
  }

  return { crmUserId };
}
