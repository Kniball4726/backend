import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { AuthenticatedUser } from '../enums/role.enum';
import {
  createTenantContext,
  runInTenantContext,
} from '../context/tenant-context';

@Injectable()
export class TenantContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context
      .switchToHttp()
      .getRequest<{ user?: AuthenticatedUser }>();
    const actor = request.user;
    if (!actor) {
      return next.handle();
    }
    return runInTenantContext(createTenantContext(actor), () =>
      next.handle(),
    ) as Observable<unknown>;
  }
}
