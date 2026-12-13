import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ZodValidationException } from 'nestjs-zod';

interface FastifyReplyLike {
  status(code: number): FastifyReplyLike;
  header?(name: string, value: string): FastifyReplyLike;
  send(payload: unknown): void;
}

interface FastifyRequestLike {
  url: string;
  method: string;
  id?: string;
  headers?: Record<string, string | string[] | undefined>;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const reply = ctx.getResponse<FastifyReplyLike>();
    const request = ctx.getRequest<FastifyRequestLike>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let code = 'INTERNAL_SERVER_ERROR';
    let message = 'Error interno del servidor';
    let details: unknown = undefined;

    if (exception instanceof ZodValidationException) {
      status = HttpStatus.BAD_REQUEST;
      code = 'VALIDATION_ERROR';
      message = 'Los datos enviados no cumplen con el esquema requerido';
      const zodError = exception.getZodError();
      details =
        typeof zodError === 'object' &&
        zodError !== null &&
        'flatten' in zodError &&
        typeof zodError.flatten === 'function'
          ? zodError.flatten()
          : zodError;
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      const response = exception.getResponse();
      if (typeof response === 'string') {
        message = response;
      } else if (typeof response === 'object' && response !== null) {
        const resObj = response as Record<string, unknown>;
        message = (resObj.message as string) || exception.message;
        code = (resObj.code as string) || HttpStatus[status] || 'HTTP_ERROR';
        details = resObj.details;
      }
    } else if (
      typeof exception === 'object' &&
      exception !== null &&
      'code' in exception
    ) {
      const mongoErr = exception as {
        code?: number;
        errmsg?: string;
        errInfo?: unknown;
      };
      if (mongoErr.code === 11000) {
        status = HttpStatus.CONFLICT;
        code = 'DUPLICATE_KEY';
        message = 'Ya existe un registro con ese identificador único en MongoDB.';
      } else if (mongoErr.code === 121) {
        status = HttpStatus.BAD_REQUEST;
        code = 'DB_SCHEMA_VALIDATION_FAILED';
        message =
          'El motor de MongoDB Atlas rechazó el documento por violar las reglas $jsonSchema.';
        details = mongoErr.errInfo;
      }
    } else if (
      typeof exception === 'object' &&
      exception !== null &&
      'statusCode' in exception &&
      typeof (exception as any).statusCode === 'number'
    ) {
      const fastifyErr = exception as {
        statusCode: number;
        code?: string;
        message?: string;
      };
      status = fastifyErr.statusCode;
      code = fastifyErr.code || HttpStatus[status] || 'BAD_REQUEST';
      message = fastifyErr.message || 'Error en la petición';
    }

    const rawReqId = request.headers?.['x-request-id'] || request.id;
    const requestId = Array.isArray(rawReqId) ? rawReqId[0] : rawReqId;

    if (status >= 500) {
      this.logger.error(
        JSON.stringify({
          level: 'error',
          requestId: requestId || null,
          method: request.method,
          path: request.url,
          status,
          code,
          message,
        }),
        exception instanceof Error ? exception.stack : String(exception),
      );
    }

    if (requestId && typeof reply.header === 'function') {
      reply.header('x-request-id', String(requestId));
    }

    reply.status(status).send({
      success: false,
      error: {
        code,
        message,
        details,
        requestId: requestId || undefined,
        timestamp: new Date().toISOString(),
        path: request.url,
      },
    });
  }
}
