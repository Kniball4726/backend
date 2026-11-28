import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { Connection, Model } from 'mongoose';
import { AuthenticatedUser } from '../../../common/enums/role.enum';
import { parseCompanyObjectId } from '../../../common/helpers/tenant.helper';
import { AfipInvoiceService } from '../../afip/services/afip-invoice.service';
import { Product, ProductDocument } from '../../catalog/schemas/product.schema';
import { CrmService } from '../../crm/crm.service';
import {
  InventoryMovement,
  InventoryMovementDocument,
} from '../../inventory/schemas/inventory-movement.schema';
import { MasterService } from '../../master/master.service';
import { TreasuryService } from '../../treasury/treasury.service';
import { validateAndParseProductIds } from '../domain/sale-line.calculator';
import { CancelSaleDto, CreateSaleDto } from '../dto/sale.dto';
import {
  emitAfipCreditNoteForExistingSale,
  emitAfipInvoiceForExistingSale,
  tryEmitAfipAfterSale,
  tryEmitAfipCreditNoteAfterCancel,
} from '../helpers/sale-afip.helper';
import { executeSaleCancellation } from '../helpers/sale-cancellation.helper';
import {
  assertPosOperational,
  persistSaleInTransaction,
  resolveIdempotencyKey,
} from '../helpers/sale-creation.helper';
import { Sale, SaleDocument } from '../schemas/sale.schema';

@Injectable()
export class SalesTransactionService {
  private readonly logger = new Logger(SalesTransactionService.name);

  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(Sale.name) private readonly saleModel: Model<SaleDocument>,
    @InjectModel(Product.name)
    private readonly productModel: Model<ProductDocument>,
    @InjectModel(InventoryMovement.name)
    private readonly movementModel: Model<InventoryMovementDocument>,
    private readonly crmService: CrmService,
    @Optional() private readonly masterService?: MasterService,
    @Optional() private readonly treasuryService?: TreasuryService,
    @Optional() private readonly afipInvoiceService?: AfipInvoiceService,
  ) {}

  /**
   * Registra una venta POS de forma transaccional ACID e Idempotente (sin consultas N+1).
   */
  async createSale(
    dto: CreateSaleDto,
    cashierId: string,
    headerIdempotencyKey?: string,
    assignedBranch = 'LOCALES',
    companyId?: string | null,
  ) {
    const idempotencyKey = resolveIdempotencyKey(
      headerIdempotencyKey,
      dto.idempotencyKey,
    );
    await assertPosOperational(this.masterService, this.connection, companyId);

    const companyObjId = parseCompanyObjectId(companyId);
    const existingSale = await this.saleModel
      .findOne({
        idempotencyKey,
        ...(companyObjId ? { companyId: companyObjId } : {}),
      })
      .lean();
    if (existingSale) {
      return { idempotentReplay: true, sale: existingSale };
    }

    const productObjectIds = validateAndParseProductIds(dto.items);
    const session = await this.connection.startSession();
    try {
      const saleHolder: { doc: Record<string, unknown> | null } = { doc: null };

      await session.withTransaction(async () => {
        saleHolder.doc = await persistSaleInTransaction({
          dto,
          cashierId,
          idempotencyKey,
          assignedBranch,
          companyId,
          productObjectIds,
          session,
          connection: this.connection,
          saleModel: this.saleModel,
          productModel: this.productModel,
          movementModel: this.movementModel,
          crmService: this.crmService,
          treasuryService: this.treasuryService,
        });
      });

      const createdSaleDoc = saleHolder.doc;
      const afipError = await tryEmitAfipAfterSale({
        createdSaleDoc,
        afipInvoiceService: this.afipInvoiceService,
        fiscal: dto.fiscal,
        companyId,
        logger: this.logger,
      });

      if (createdSaleDoc) {
        void this.masterService?.dispatchWebhookEvent(
          'sale.completed',
          createdSaleDoc,
          companyId,
        );
      }

      return {
        idempotentReplay: false,
        sale: createdSaleDoc,
        ...(afipError ? { afipError } : {}),
      };
    } finally {
      await session.endSession();
    }
  }

  /**
   * Emite (o reintenta emitir de forma idempotente) la factura electrónica AFIP
   * para una venta ya registrada en el POS.
   */
  async emitAfipInvoiceForSale(
    saleId: string,
    actor: AuthenticatedUser,
    options?: {
      cbteTipoOverride?: number;
      docTipo?: number;
      docNro?: string;
      condicionIva?: string;
    },
  ) {
    return emitAfipInvoiceForExistingSale({
      saleId,
      actor,
      saleModel: this.saleModel,
      afipInvoiceService: this.afipInvoiceService,
      options,
    });
  }

  /**
   * Emite (o reintenta de forma idempotente) la Nota de Crédito electrónica AFIP
   * para una venta anulada que poseía factura autorizada.
   */
  async emitAfipCreditNoteForSale(saleId: string, actor: AuthenticatedUser) {
    return emitAfipCreditNoteForExistingSale({
      saleId,
      actor,
      saleModel: this.saleModel,
      afipInvoiceService: this.afipInvoiceService,
    });
  }

  /**
   * Anula una venta con transacción ACID: revierte el stock al Kardex (RETURN),
   * restaura el descuento CRM de un solo uso (si se utilizó), descuenta el saldo de Caja
   * y emite automáticamente la Nota de Crédito AFIP si la venta tenía CAE.
   */
  async cancelSale(
    saleId: string,
    dto: CancelSaleDto,
    actorId: string,
    actor?: AuthenticatedUser,
  ) {
    const result = await executeSaleCancellation({
      saleId,
      dto,
      actorId,
      actor,
      connection: this.connection,
      saleModel: this.saleModel,
      productModel: this.productModel,
      movementModel: this.movementModel,
      crmService: this.crmService,
      treasuryService: this.treasuryService,
      masterService: this.masterService,
    });

    const companyId =
      actor?.companyId ??
      (result.sale?.companyId ? String(result.sale.companyId) : null);
    const afipCreditNoteError = await tryEmitAfipCreditNoteAfterCancel({
      cancelledSaleDoc: result.sale,
      afipInvoiceService: this.afipInvoiceService,
      companyId,
      logger: this.logger,
    });

    return {
      ...result,
      ...(afipCreditNoteError ? { afipCreditNoteError } : {}),
    };
  }
}
