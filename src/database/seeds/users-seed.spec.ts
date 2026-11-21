import { Logger } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { Db } from 'mongodb';
import { seedUsersAndMasterSettings } from './users-and-settings.seed';

type UpdateCall = {
  filter: { email?: string; key?: string };
  update: {
    $set?: Record<string, unknown>;
    $setOnInsert?: Record<string, unknown>;
  };
};

function buildFakeDb(upsertedCount: number) {
  const userUpdates: UpdateCall[] = [];
  const collection = (name: string) => ({
    deleteMany: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({}),
    insertOne: jest.fn().mockResolvedValue({}),
    countDocuments: jest.fn().mockResolvedValue(1),
    findOne: jest.fn().mockResolvedValue({ _id: 'id' }),
    updateOne: jest.fn().mockImplementation(async (filter, update) => {
      if (filter.email) userUpdates.push({ filter, update });
      return { upsertedCount };
    }),
    _name: name,
  });
  return { db: { collection } as unknown as Db, userUpdates };
}

const SEED_ENV_KEYS = [
  'SEED_MASTER_PASSWORD',
  'SEED_ADMIN_PASSWORD',
  'SEED_CRM_PASSWORD',
  'SEED_CASHIER_PASSWORD',
];

describe('Seed de usuarios (contraseñas por variable de entorno)', () => {
  const original: Record<string, string | undefined> = {};
  let logger: Logger;

  beforeEach(() => {
    SEED_ENV_KEYS.forEach((k) => {
      original[k] = process.env[k];
      delete process.env[k];
    });
    logger = { log: jest.fn(), warn: jest.fn() } as unknown as Logger;
  });

  afterEach(() => {
    SEED_ENV_KEYS.forEach((k) => {
      if (original[k] === undefined) delete process.env[k];
      else process.env[k] = original[k];
    });
  });

  it('sin variables: no pisa la contraseña existente (el MASTER no recibe passwordHash en $set)', async () => {
    const { db, userUpdates } = buildFakeDb(0);
    await seedUsersAndMasterSettings(db, logger);

    expect(userUpdates).toHaveLength(4);
    for (const call of userUpdates) {
      expect(call.update.$set).not.toHaveProperty('passwordHash');
    }
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('sin variables y usuario nuevo: crea contraseña temporal aleatoria y la informa una vez', async () => {
    const { db, userUpdates } = buildFakeDb(1);
    await seedUsersAndMasterSettings(db, logger);

    expect(logger.warn).toHaveBeenCalledTimes(4);
    const hashes = userUpdates.map(
      (c) => c.update.$setOnInsert?.passwordHash as string,
    );
    hashes.forEach((h) => expect(typeof h).toBe('string'));
    expect(new Set(hashes).size).toBe(4);
  });

  it('con SEED_MASTER_PASSWORD: aplica ese valor al MASTER en cada ejecución', async () => {
    process.env.SEED_MASTER_PASSWORD = 'clave-de-prueba-seed-1';
    const { db, userUpdates } = buildFakeDb(0);
    await seedUsersAndMasterSettings(db, logger);

    const master = userUpdates.find((c) => c.update.$set?.role === 'MASTER');
    expect(master).toBeDefined();
    const hash = master!.update.$set!.passwordHash as string;
    expect(await bcrypt.compare('clave-de-prueba-seed-1', hash)).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('no reactiva usuarios no-MASTER ya existentes (rol/isActive solo en el alta)', async () => {
    const { db, userUpdates } = buildFakeDb(0);
    await seedUsersAndMasterSettings(db, logger);

    for (const call of userUpdates) {
      const isMaster = call.update.$set?.role === 'MASTER';
      if (!isMaster) {
        expect(call.update.$set).not.toHaveProperty('isActive');
        expect(call.update.$setOnInsert).toHaveProperty('isActive', true);
      }
    }
  });
});
