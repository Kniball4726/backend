import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { InventoryService } from './inventory.service';

describe('Inventory Module (Kardex & Stock Adjustments)', () => {
  it('getProductMovements debe filtrar por companyId, type, fechas y paginar', async () => {
    const productId = new Types.ObjectId().toString();
    const companyId = new Types.ObjectId().toString();
    const lean = jest.fn().mockResolvedValue([]);
    const limit = jest.fn().mockReturnValue({ lean });
    const skip = jest.fn().mockReturnValue({ limit });
    const sort = jest.fn().mockReturnValue({ skip, limit });
    const find = jest.fn().mockReturnValue({ sort });

    const service = new InventoryService(
      {} as never,
      {} as never,
      { find } as never,
    );

    const from = '2026-11-01T00:00:00.000Z';
    const to = '2026-11-28T23:59:59.999Z';
    await service.getProductMovements(productId, companyId, {
      type: 'sale',
      from,
      to,
      page: 2,
      limit: 30,
    });

    expect(find).toHaveBeenCalledWith({
      productId: new Types.ObjectId(productId),
      companyId: new Types.ObjectId(companyId),
      type: 'SALE',
      createdAt: {
        $gte: new Date(from),
        $lte: new Date(to),
      },
    });
    expect(skip).toHaveBeenCalledWith(30);
    expect(limit).toHaveBeenCalledWith(30);
  });

  it('getProductMovements debe rechazar ObjectId inválido', async () => {
    const service = new InventoryService(
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(service.getProductMovements('bad-id')).rejects.toThrow(
      BadRequestException,
    );
  });
});
