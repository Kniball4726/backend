import {
  Body,
  Controller,
  Get,
  Param,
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
import { AdjustStockDto } from './dto/inventory.dto';
import { InventoryService } from './inventory.service';

@ApiTags('Inventory (Control de Stock y Kardex)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('inventory')
export class InventoryController {
  constructor(private readonly inventoryService: InventoryService) {}

  @Post('adjust')
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary:
      'Registrar entrada de mercancía o ajuste de inventario con transacción ACID [Solo ADMIN]',
  })
  adjustStock(
    @Body() dto: AdjustStockDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.inventoryService.adjustStock(
      dto,
      user.sub,
      resolveScopedCompanyId(user),
    );
  }

  @Get('products/:productId/movements')
  @Roles(UserRole.ADMIN, UserRole.CASHIER)
  @ApiOperation({ summary: 'Consultar Kardex (historial de movimientos) de un producto' })
  @ApiQuery({ name: 'type', required: false, description: 'INITIAL, SALE, ADJUSTMENT, RETURN, RESTOCK' })
  @ApiQuery({ name: 'from', required: false, description: 'Fecha inicio ISO-8601' })
  @ApiQuery({ name: 'to', required: false, description: 'Fecha fin ISO-8601' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  getMovements(
    @Param('productId') productId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query('type') type?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.inventoryService.getProductMovements(
      productId,
      resolveScopedCompanyId(user),
      {
        type,
        from,
        to,
        page: page ? Number(page) : undefined,
        limit: limit ? Number(limit) : undefined,
      },
    );
  }
}
