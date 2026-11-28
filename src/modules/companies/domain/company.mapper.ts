import { Types } from 'mongoose';
import { cleanCuit, formatCuit } from '../../afip/domain/afip-cuit.validator';
import { CreateCompanyDto, UpdateBrandingDto, UpdateCompanyDto } from '../dto/company.dto';

export interface CompanyBranding {
  logoUrl?: string | null;
  bannerUrl?: string | null;
  primaryColor?: string | null;
  slogan?: string | null;
  customSvg?: string | null;
}

export interface CompanyEntity {
  _id: Types.ObjectId;
  name: string;
  legalName: string;
  cuit: string;
  cuitFormatted: string;
  status: 'ACTIVE' | 'SUSPENDED' | 'INACTIVE';
  address: string | null;
  phone: string | null;
  email: string | null;
  branding: CompanyBranding;
  isDefault: boolean;
  afipEnabled: boolean;
  mercadoPagoEnabled: boolean;
  posPaused?: boolean;
  posPausedReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PublicBrandingInfo {
  companyId: string;
  companyName: string;
  legalName: string;
  cuit: string;
  slogan: string;
  logoUrl: string;
  bannerUrl: string;
  primaryColor: string;
  customSvg: string | null;
  status: string;
}

export const DEFAULT_BRANDING: PublicBrandingInfo = {
  companyId: 'default',
  companyName: 'Comercio Principal (SaaS)',
  legalName: 'Empresa Matriz S.A.',
  cuit: '30-71234567-9',
  slogan: 'PLATAFORMA SAAS MULTI-TENANT',
  logoUrl: '/justi-logo.svg',
  bannerUrl: '/justi-logo.svg',
  primaryColor: '#1B5E91',
  customSvg: null,
  status: 'ACTIVE',
};

export function mapDocToCompanyEntity(doc: any): CompanyEntity {
  return {
    _id: doc._id,
    name: doc.name,
    legalName: doc.legalName,
    cuit: doc.cuit,
    cuitFormatted: doc.cuitFormatted || formatCuit(doc.cuit),
    status: doc.status,
    address: doc.address || null,
    phone: doc.phone || null,
    email: doc.email || null,
    branding: doc.branding || {},
    isDefault: Boolean(doc.isDefault),
    afipEnabled: Boolean(doc.afipEnabled),
    mercadoPagoEnabled: Boolean(doc.mercadoPagoEnabled),
    posPaused: Boolean(doc.posPaused),
    posPausedReason: doc.posPausedReason || null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export function mapDocToPublicBranding(doc: any): PublicBrandingInfo {
  if (!doc) {
    return DEFAULT_BRANDING;
  }

  return {
    companyId: doc._id.toString(),
    companyName: doc.name || DEFAULT_BRANDING.companyName,
    legalName: doc.legalName || DEFAULT_BRANDING.legalName,
    cuit: doc.cuitFormatted || doc.cuit || DEFAULT_BRANDING.cuit,
    slogan: doc.branding?.slogan || DEFAULT_BRANDING.slogan,
    logoUrl: doc.branding?.logoUrl || DEFAULT_BRANDING.logoUrl,
    bannerUrl: doc.branding?.bannerUrl || DEFAULT_BRANDING.bannerUrl,
    primaryColor: doc.branding?.primaryColor || DEFAULT_BRANDING.primaryColor,
    customSvg: doc.branding?.customSvg || null,
    status: doc.status || 'ACTIVE',
  };
}

export function buildDefaultCompanyDoc(now: Date = new Date()): CompanyEntity {
  return {
    _id: new Types.ObjectId(),
    name: DEFAULT_BRANDING.companyName,
    legalName: DEFAULT_BRANDING.legalName,
    cuit: cleanCuit(DEFAULT_BRANDING.cuit),
    cuitFormatted: DEFAULT_BRANDING.cuit,
    status: 'ACTIVE',
    address: 'Av. Principal 1234, Sede Central',
    phone: '+54 11 0000-0000',
    email: 'contacto@empresa.com',
    branding: {
      logoUrl: DEFAULT_BRANDING.logoUrl,
      bannerUrl: DEFAULT_BRANDING.bannerUrl,
      primaryColor: DEFAULT_BRANDING.primaryColor,
      slogan: DEFAULT_BRANDING.slogan,
      customSvg: null,
    },
    isDefault: true,
    afipEnabled: false,
    mercadoPagoEnabled: false,
    createdAt: now,
    updatedAt: now,
  };
}

export function buildNewCompanyDoc(
  dto: CreateCompanyDto,
  rawCuit: string,
  now: Date = new Date(),
): CompanyEntity {
  return {
    _id: new Types.ObjectId(),
    name: dto.name.trim(),
    legalName: dto.legalName.trim(),
    cuit: rawCuit,
    cuitFormatted: formatCuit(rawCuit),
    status: 'ACTIVE',
    address: dto.address?.trim() || null,
    phone: dto.phone?.trim() || null,
    email: dto.email?.trim() || null,
    branding: {
      logoUrl: dto.branding?.logoUrl || DEFAULT_BRANDING.logoUrl,
      bannerUrl: dto.branding?.bannerUrl || DEFAULT_BRANDING.bannerUrl,
      primaryColor: dto.branding?.primaryColor || DEFAULT_BRANDING.primaryColor,
      slogan: dto.branding?.slogan || DEFAULT_BRANDING.slogan,
      customSvg: dto.branding?.customSvg || null,
    },
    isDefault: false,
    afipEnabled: false,
    mercadoPagoEnabled: false,
    posPaused: false,
    posPausedReason: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function mergeBrandingUpdate(
  targetDoc: any,
  dto: UpdateBrandingDto,
  now: Date = new Date(),
): Record<string, any> {
  const currentBranding = targetDoc.branding || {};
  const updatedBranding: CompanyBranding = {
    logoUrl: dto.logoUrl !== undefined ? dto.logoUrl : currentBranding.logoUrl,
    bannerUrl:
      dto.bannerUrl !== undefined ? dto.bannerUrl : currentBranding.bannerUrl,
    primaryColor:
      dto.primaryColor !== undefined
        ? dto.primaryColor
        : currentBranding.primaryColor,
    slogan: dto.slogan !== undefined ? dto.slogan : currentBranding.slogan,
    customSvg:
      dto.customSvg !== undefined ? dto.customSvg : currentBranding.customSvg,
  };

  const updates: Record<string, any> = {
    branding: updatedBranding,
    updatedAt: now,
  };

  if (dto.companyName?.trim()) {
    updates.name = dto.companyName.trim();
  }
  if (dto.legalName?.trim()) {
    updates.legalName = dto.legalName.trim();
  }

  return updates;
}

export function buildCompanyUpdateFields(
  dto: UpdateCompanyDto,
  existing: CompanyEntity,
  now: Date = new Date(),
): Record<string, any> {
  const updates: Record<string, any> = { updatedAt: now };

  if (dto.name !== undefined) updates.name = dto.name.trim();
  if (dto.legalName !== undefined) updates.legalName = dto.legalName.trim();
  if (dto.address !== undefined) updates.address = dto.address?.trim() || null;
  if (dto.phone !== undefined) updates.phone = dto.phone?.trim() || null;
  if (dto.email !== undefined) updates.email = dto.email?.trim() || null;
  if (dto.status !== undefined) updates.status = dto.status;
  if (dto.posPaused !== undefined) updates.posPaused = dto.posPaused;
  if (dto.posPausedReason !== undefined) {
    updates.posPausedReason = dto.posPausedReason?.trim() || null;
  }
  if (dto.branding !== undefined) {
    updates.branding = { ...existing.branding, ...dto.branding };
  }

  return updates;
}
