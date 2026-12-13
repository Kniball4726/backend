import { ConfigService } from '@nestjs/config';
import { DatabaseModule } from './database.module';

describe('DatabaseModule provisioning safety', () => {
  function createModule(values: Record<string, string>, db = {}) {
    const configService = {
      get: jest.fn((key: string, defaultValue?: string) =>
        values[key] ?? defaultValue,
    ),
    } as unknown as ConfigService;
    return {
      module: new DatabaseModule({ db } as never, configService),
      db,
    };
  }

  it('blocks automatic schema/index changes at production startup', async () => {
    const { module, db } = createModule({
      NODE_ENV: 'production',
      DB_AUTO_PROVISION: 'true',
    });

    await expect(module.onModuleInit()).rejects.toThrow(
      /no se permite durante el arranque en producción/,
    );
    expect(db).toEqual({});
  });

  it('does not provision when automatic provisioning is disabled', async () => {
    const { module } = createModule({
      NODE_ENV: 'production',
      DB_AUTO_PROVISION: 'false',
      DB_AUTO_SEED: 'false',
    });

    await expect(module.onModuleInit()).resolves.toBeUndefined();
  });

  it('rejects a seed configuration without provisioning enabled', async () => {
    const { module } = createModule({
      NODE_ENV: 'development',
      DB_AUTO_PROVISION: 'false',
      DB_AUTO_SEED: 'true',
    });

    await expect(module.onModuleInit()).rejects.toThrow(
      /DB_AUTO_SEED requiere DB_AUTO_PROVISION=true/,
    );
  });
});
