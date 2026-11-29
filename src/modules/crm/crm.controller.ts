import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthenticatedUser, UserRole } from '../../common/enums/role.enum';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { resolveScopedCompanyId } from '../../common/helpers/tenant.helper';
import { CrmService } from './crm.service';
import {
  AssignDiscountDto,
  CreateOrLoadCustomerDto,
  UpdateCustomerDto,
} from './dto/customer.dto';

@ApiTags('CRM (Clientes y Asignación de Descuentos de 1 Uso)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('crm/customers')
export class CrmController {
  constructor(private readonly crmService: CrmService) {}

  @Post()
  @Roles(UserRole.CRM, UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Registrar cliente con Nombres, Mail y Descuento % (registra fecha y hora automáticamente) [Rol: CRM, ADMIN]',
  })
  registerOrUpdate(
    @Body() dto: CreateOrLoadCustomerDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    const targetBranch =
      (user.role === UserRole.ADMIN || user.role === UserRole.MASTER) && dto.branch
        ? dto.branch
        : user.branch || 'LOCALES';
    return this.crmService.registerCustomerWithDiscount(
      dto,
      user.sub,
      targetBranch,
      resolveScopedCompanyId(user),
    );
  }

  @Patch(':id/discount')
  @Roles(UserRole.CRM, UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Asignar/recargar un nuevo porcentaje de descuento de un solo uso a un cliente existente [Rol: CRM, ADMIN]',
  })
  assignDiscount(
    @Param('id') id: string,
    @Body() dto: AssignDiscountDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.crmService.assignDiscount(
      id,
      dto,
      user.sub,
      resolveScopedCompanyId(user),
    );
  }

  @Patch(':id')
  @Roles(UserRole.CRM, UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Modificar datos del cliente (nombres, mail, descuento, DNI, etc.) [Rol: CRM, ADMIN]',
  })
  update(
    @Param('id') id: string,
    @Body() dto: UpdateCustomerDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.crmService.updateCustomer(
      id,
      dto,
      user.sub,
      resolveScopedCompanyId(user),
    );
  }

  @Delete(':id')
  @Roles(UserRole.CRM, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Eliminar cliente del CRM [Rol: CRM, ADMIN]',
  })
  delete(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.crmService.deleteCustomer(
      id,
      user.sub,
      resolveScopedCompanyId(user),
    );
  }

  @Get('search')
  @Roles(UserRole.CASHIER, UserRole.CRM, UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Buscar cliente desde el POS por nombre o mail y consultar si tiene descuento disponible [Rol: CASHIER, CRM, ADMIN]',
  })
  @ApiQuery({
    name: 'q',
    required: false,
    description: 'Texto a buscar en nombres o mail del cliente',
  })
  @ApiQuery({
    name: 'onlyWithDiscount',
    required: false,
    type: Boolean,
    description: 'Filtrar solo clientes que tienen un descuento vigente sin usar',
  })
  @ApiQuery({ name: 'branch', required: false, enum: ['LOCALES', 'CARRERAS'] })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'page', required: false })
  search(
    @CurrentUser() user: AuthenticatedUser,
    @Query('q') q?: string,
    @Query('onlyWithDiscount') onlyWithDiscount?: string,
    @Query('branch') branch?: string,
    @Query('limit') limit?: string,
    @Query('page') page?: string,
  ) {
    return this.crmService.searchForPos(
      q,
      onlyWithDiscount === 'true',
      resolveScopedCompanyId(user),
      {
        branch,
        limit: limit ? Number(limit) : undefined,
        page: page ? Number(page) : undefined,
      },
    );
  }

  @Get(':id')
  @Roles(UserRole.CASHIER, UserRole.CRM, UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Obtener detalle completo del cliente y su historial de descuentos [Rol: CASHIER, CRM, ADMIN]',
  })
  findOne(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.crmService.findById(id, resolveScopedCompanyId(user));
  }
}
