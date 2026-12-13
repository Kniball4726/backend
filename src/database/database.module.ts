import { Global, Logger, Module, OnModuleInit } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { InjectConnection, MongooseModule } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { provisionMongoDatabase } from './db-provisioner';

@Global()
@Module({
  imports: [
    MongooseModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        return {
          uri: config.getOrThrow<string>('MONGODB_URI'),
          autoIndex: false, // DB-First maneja los índices explícitamente en db-provisioner
        };
      },
    }),
  ],
  exports: [MongooseModule],
})
export class DatabaseModule implements OnModuleInit {
  private readonly logger = new Logger(DatabaseModule.name);

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly configService: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    const autoProvision =
      this.configService.get<string>('DB_AUTO_PROVISION', 'false') === 'true';
    const autoSeed =
      this.configService.get<string>('DB_AUTO_SEED', 'false') === 'true';
    const isProduction =
      this.configService.get<string>('NODE_ENV') === 'production';

    if (autoSeed && !autoProvision) {
      throw new Error(
        'DB_AUTO_SEED requiere DB_AUTO_PROVISION=true para ejecutar el seed.',
      );
    }

    if (isProduction && autoProvision) {
      throw new Error(
        'DB_AUTO_PROVISION no se permite durante el arranque en producción. Ejecuta el aprovisionamiento mediante el proceso controlado.',
      );
    }

    if (!autoProvision) {
      this.logger.log(
        'Aprovisionamiento automático deshabilitado; se conserva el esquema existente.',
      );
      return;
    }

    if (!this.connection.db) {
      throw new Error(
        'No se puede aprovisionar MongoDB: la conexión a la base de datos no está disponible.',
      );
    }

    await provisionMongoDatabase(this.connection.db, { runSeed: autoSeed });
  }
}
