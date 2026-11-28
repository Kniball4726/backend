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
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthenticatedUser, UserRole } from '../../common/enums/role.enum';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import {
  AssignUserBranchDto,
  CreateUserDto,
  ResetUserPasswordDto,
  UpdateUserStatusDto,
} from './dto/user.dto';
import { UsersService, UserSummary } from './users.service';

@ApiTags('Users (Operadores: ADMIN, CRM, CASHIER y Asignación de Sucursal LOCALES | CARRERAS)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Post()
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Crear un nuevo usuario (ADMIN solo por MASTER; CRM o CASHIER por ADMIN/MASTER) asignándole sucursal y empresa',
  })
  create(
    @Body() dto: CreateUserDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.usersService.create(dto, user);
  }

  @Patch(':id/branch')
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Asignar o cambiar la sucursal (LOCALES o CARRERAS) de un vendedor o usuario CRM [Solo ADMIN/MASTER]',
  })
  assignBranch(
    @Param('id') id: string,
    @Body() dto: AssignUserBranchDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<UserSummary> {
    return this.usersService.assignBranch(id, dto.branch, user);
  }

  @Patch(':id/status')
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Activar o desactivar un operador (al desactivar revoca sus sesiones activas) [Solo ADMIN/MASTER]',
  })
  updateStatus(
    @Param('id') id: string,
    @Body() dto: UpdateUserStatusDto,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<UserSummary> {
    return this.usersService.updateStatus(id, dto.isActive, user);
  }

  @Patch(':id/password')
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Restablecer contraseña de un operador e invalidar sesiones previas [Solo ADMIN/MASTER]',
  })
  resetPassword(
    @Param('id') id: string,
    @Body() dto: ResetUserPasswordDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.usersService.resetPassword(id, dto.newPassword, user);
  }

  @Delete(':id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Eliminar permanentemente un operador (MASTER puede eliminar cualquier operador excepto a sí mismo; ADMIN solo CASHIER/CRM de su empresa)',
  })
  delete(
    @Param('id') id: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<{ deleted: boolean; id: string; email: string }> {
    return this.usersService.delete(id, user);
  }

  @Get()
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Listar usuarios registrados con filtro opcional de empresa [Solo ADMIN/MASTER]',
  })
  findAll(
    @CurrentUser() user: AuthenticatedUser,
    @Query('companyId') companyId?: string,
  ): Promise<UserSummary[]> {
    return this.usersService.findAll(user, companyId);
  }
}
