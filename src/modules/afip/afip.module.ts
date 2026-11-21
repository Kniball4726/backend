import { Global, Module } from '@nestjs/common';
import { AfipInvoiceService } from './services/afip-invoice.service';
import { AfipWsaaService } from './services/afip-wsaa.service';
import { AfipWsfeService } from './services/afip-wsfe.service';

@Global()
@Module({
  providers: [AfipWsaaService, AfipWsfeService, AfipInvoiceService],
  exports: [AfipWsaaService, AfipWsfeService, AfipInvoiceService],
})
export class AfipModule {}
