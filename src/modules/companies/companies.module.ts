import { Module } from '@nestjs/common';
import { CompaniesController } from './companies.controller';
import { CompaniesService } from './companies.service';
import { CompanyBrandingService } from './services/company-branding.service';

@Module({
  controllers: [CompaniesController],
  providers: [CompanyBrandingService, CompaniesService],
  exports: [CompaniesService, CompanyBrandingService],
})
export class CompaniesModule {}
