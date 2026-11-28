import {
  Controller,
  Get,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Connection } from 'mongoose';

@ApiTags('Health (Estado y Conectividad Móvil)')
@Controller('health')
export class HealthController {
  constructor(
    @Optional() @InjectConnection() private readonly connection?: Connection,
  ) {}

  @Get()
  @ApiOperation({
    summary:
      'Heartbeat y verificación de salud de MongoDB para monitoreo y cliente móvil',
  })
  async check() {
    const readyState = this.connection?.readyState ?? 1;
    const isConnected = readyState === 1;

    if (!isConnected) {
      throw new ServiceUnavailableException({
        status: 'degraded',
        service: 'justimobile-pos-crm-api',
        database: { connected: false, readyState },
        serverTimestamp: new Date().toISOString(),
      });
    }

    let dbPingMs: number | null = null;
    if (this.connection?.db) {
      const start = Date.now();
      try {
        await this.connection.db.admin().ping();
        dbPingMs = Date.now() - start;
      } catch {
        throw new ServiceUnavailableException({
          status: 'degraded',
          service: 'justimobile-pos-crm-api',
          database: { connected: false, readyState },
          serverTimestamp: new Date().toISOString(),
        });
      }
    }

    return {
      status: 'ok',
      service: 'justimobile-pos-crm-api',
      database: {
        connected: true,
        pingMs: dbPingMs,
      },
      serverTimestamp: new Date().toISOString(),
    };
  }
}
