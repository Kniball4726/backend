import { HealthController } from './health.controller';

describe('HealthController data environment', () => {
  const previousEnvironment = process.env.DATA_ENVIRONMENT;
  const connection = {
    readyState: 1,
    db: {
      admin: () => ({
        ping: async () => ({ ok: 1 }),
      }),
    },
  };

  afterEach(() => {
    if (previousEnvironment === undefined) {
      delete process.env.DATA_ENVIRONMENT;
    } else {
      process.env.DATA_ENVIRONMENT = previousEnvironment;
    }
  });

  it.each([
    ['sandbox', 'sandbox'],
    ['production', 'production'],
    [undefined, 'unknown'],
    ['staging', 'unknown'],
  ] as const)(
    'reports %s as %s without exposing database credentials',
    async (configuredEnvironment, expectedEnvironment) => {
      if (configuredEnvironment === undefined) {
        delete process.env.DATA_ENVIRONMENT;
      } else {
        process.env.DATA_ENVIRONMENT = configuredEnvironment;
      }

      const result = await new HealthController(connection as never).check();

      expect(result.dataEnvironment).toBe(expectedEnvironment);
      expect(result).not.toHaveProperty('database.uri');
      expect(result).not.toHaveProperty('database.name');
    },
  );
});
