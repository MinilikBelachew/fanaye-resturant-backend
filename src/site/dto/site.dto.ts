import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

function emptyToUndefined({ value }: { value: unknown }) {
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return value;
}

export class SiteThemeDto {
  @ApiProperty({ example: '#e85d04' })
  @IsString()
  primaryColor: string;

  @ApiProperty({ example: '#0f172a' })
  @IsString()
  accentColor: string;

  @ApiProperty({ example: '#fffaf5' })
  @IsString()
  backgroundColor: string;

  @ApiProperty({ example: '#0f172a' })
  @IsString()
  textColor: string;

  @ApiPropertyOptional({ example: 'https://...' })
  @IsOptional()
  @IsString()
  logoUrl?: string | null;

  @ApiPropertyOptional({ example: 'Fraunces' })
  @IsOptional()
  @IsString()
  fontDisplay?: string;

  @ApiPropertyOptional({ example: 'DM Sans' })
  @IsOptional()
  @IsString()
  fontBody?: string;

  @ApiPropertyOptional({
    example: 'solid',
    enum: ['solid', 'gradient', 'image'],
  })
  @IsOptional()
  @IsString()
  backgroundType?: string | null;

  @ApiPropertyOptional({
    example: 'linear-gradient(135deg, #fffbeb 0%, #fef3c7 100%)',
  })
  @IsOptional()
  @IsString()
  backgroundGradient?: string | null;

  @ApiPropertyOptional({ example: 'https://...' })
  @IsOptional()
  @IsString()
  backgroundImageUrl?: string | null;

  @ApiPropertyOptional({ example: 0.85 })
  @IsOptional()
  backgroundOverlayOpacity?: number | null;

  @ApiPropertyOptional({ example: 'md', enum: ['none', 'md', 'xl', 'full'] })
  @IsOptional()
  @IsString()
  borderRadius?: string | null;
}

export class UpdateSiteThemeDto {
  @ApiPropertyOptional({ example: '#e85d04' })
  @IsOptional()
  @IsString()
  primaryColor?: string;

  @ApiPropertyOptional({ example: '#0f172a' })
  @IsOptional()
  @IsString()
  accentColor?: string;

  @ApiPropertyOptional({ example: '#fffaf5' })
  @IsOptional()
  @IsString()
  backgroundColor?: string;

  @ApiPropertyOptional({ example: '#0f172a' })
  @IsOptional()
  @IsString()
  textColor?: string;

  @ApiPropertyOptional({ example: 'https://...' })
  @IsOptional()
  @IsString()
  logoUrl?: string | null;

  @ApiPropertyOptional({ example: 'Fraunces' })
  @IsOptional()
  @IsString()
  fontDisplay?: string;

  @ApiPropertyOptional({ example: 'DM Sans' })
  @IsOptional()
  @IsString()
  fontBody?: string;

  @ApiPropertyOptional({
    example: 'solid',
    enum: ['solid', 'gradient', 'image'],
  })
  @IsOptional()
  @IsString()
  backgroundType?: string | null;

  @ApiPropertyOptional({
    example: 'linear-gradient(135deg, #fffbeb 0%, #fef3c7 100%)',
  })
  @IsOptional()
  @IsString()
  backgroundGradient?: string | null;

  @ApiPropertyOptional({ example: 'https://...' })
  @IsOptional()
  @IsString()
  backgroundImageUrl?: string | null;

  @ApiPropertyOptional({ example: 0.85 })
  @IsOptional()
  backgroundOverlayOpacity?: number | null;

  @ApiPropertyOptional({ example: 'md', enum: ['none', 'md', 'xl', 'full'] })
  @IsOptional()
  @IsString()
  borderRadius?: string | null;
}

export class TenantProfileDto {
  @ApiPropertyOptional({ example: '+251 911 234 567' })
  @IsOptional()
  @IsString()
  phone?: string | null;

  @ApiPropertyOptional({ example: 'contact@fanaye.com' })
  @IsOptional()
  @IsString()
  email?: string | null;

  @ApiPropertyOptional({ example: 'Bole Medhanialem, Street 4' })
  @IsOptional()
  @IsString()
  address?: string | null;

  @ApiPropertyOptional({ example: 'Addis Ababa' })
  @IsOptional()
  @IsString()
  city?: string | null;

  @ApiPropertyOptional({ example: 'Mon - Sun: 8:00 AM - 10:00 PM' })
  @IsOptional()
  @IsString()
  hours?: string | null;

  @ApiPropertyOptional({
    example: 'Authentic Ethiopian Flavors & Modern Hospitality',
  })
  @IsOptional()
  @IsString()
  tagline?: string | null;

  @ApiPropertyOptional({
    example: 'Founded in 2018, we craft unforgettable culinary experiences.',
  })
  @IsOptional()
  @IsString()
  story?: string | null;

  @ApiPropertyOptional({ example: 'https://instagram.com/restaurant' })
  @IsOptional()
  @IsString()
  instagram?: string | null;

  @ApiPropertyOptional({ example: 'https://facebook.com/restaurant' })
  @IsOptional()
  @IsString()
  facebook?: string | null;

  @ApiPropertyOptional({ example: 'https://tiktok.com/@restaurant' })
  @IsOptional()
  @IsString()
  tiktok?: string | null;

  @ApiPropertyOptional({ example: 'https://t.me/restaurant' })
  @IsOptional()
  @IsString()
  telegram?: string | null;
}

export class UpdateSiteDto {
  @ApiPropertyOptional({ example: 'Abyssinia Grill' })
  @Transform(emptyToUndefined)
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(180)
  tenantName?: string;

  @ApiPropertyOptional({ example: 'abyssinia-grill' })
  @Transform(emptyToUndefined)
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
    message: 'Slug must be lowercase letters, numbers, and hyphens.',
  })
  slug?: string;

  @ApiPropertyOptional({ example: 'harbor-bistro' })
  @IsOptional()
  @IsString()
  templateId?: string;

  @ApiPropertyOptional({ type: () => UpdateSiteThemeDto })
  @IsOptional()
  @Type(() => UpdateSiteThemeDto)
  theme?: UpdateSiteThemeDto;

  @ApiPropertyOptional({ type: () => TenantProfileDto })
  @IsOptional()
  @Type(() => TenantProfileDto)
  profile?: TenantProfileDto;

  @ApiPropertyOptional({ description: 'Puck editor draft data JSON' })
  @IsOptional()
  @IsObject()
  draftData?: Record<string, unknown>;

  @ApiPropertyOptional({
    example: 'ETHIOPIAN',
    enum: ['ETHIOPIAN', 'GREGORIAN'],
  })
  @IsOptional()
  @IsString()
  calendarPreference?: string;

  @ApiPropertyOptional({
    example: 'SIMPLE_NET',
    enum: ['SIMPLE_NET', 'ETHIOPIAN_TAX'],
  })
  @IsOptional()
  @IsIn(['SIMPLE_NET', 'ETHIOPIAN_TAX'])
  payrollMode?: string;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  autoApproveSupplyRequests?: boolean;

  @ApiPropertyOptional({ example: false })
  @IsOptional()
  requireDriverForDispatch?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  featureInventory?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  featureCentralWarehouse?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  featureTelegramBackup?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  featureAiAdvisor?: boolean;

  @ApiPropertyOptional({ example: true })
  @IsOptional()
  featureOutsideOrders?: boolean;
}

export class SiteResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  tenantId: string;

  @ApiPropertyOptional()
  branchId?: string | null;

  @ApiPropertyOptional()
  branchName?: string | null;

  @ApiProperty()
  tenantName: string;

  @ApiProperty()
  slug: string;

  @ApiPropertyOptional({ example: 'harbor-bistro' })
  templateId?: string | null;

  @ApiProperty({ example: 'DRAFT' })
  status: string;

  @ApiProperty({ type: () => SiteThemeDto })
  theme: SiteThemeDto;

  @ApiPropertyOptional({ type: () => TenantProfileDto })
  profile?: TenantProfileDto;

  @ApiProperty()
  draftData: Record<string, unknown>;

  @ApiPropertyOptional()
  publishedData?: Record<string, unknown> | null;

  @ApiPropertyOptional()
  publishedAt?: string | null;

  @ApiProperty({ example: '/r/abyssinia-grill' })
  publicPath: string;

  @ApiPropertyOptional({
    example: 'https://abyssinia-grill.restorch.com',
    description:
      'Canonical guest URL. Subdomain when SITE_ROOT_DOMAIN is set, else apex + publicPath.',
  })
  publicUrl?: string;

  @ApiPropertyOptional({
    example: 'ETHIOPIAN',
    enum: ['ETHIOPIAN', 'GREGORIAN'],
  })
  calendarPreference?: string;

  @ApiPropertyOptional({
    example: 'SIMPLE_NET',
    enum: ['SIMPLE_NET', 'ETHIOPIAN_TAX'],
  })
  payrollMode?: string;

  @ApiPropertyOptional({ example: false })
  autoApproveSupplyRequests?: boolean;

  @ApiPropertyOptional({ example: false })
  requireDriverForDispatch?: boolean;

  @ApiPropertyOptional({ example: true })
  featureInventory?: boolean;

  @ApiPropertyOptional({ example: true })
  featureCentralWarehouse?: boolean;

  @ApiPropertyOptional({ example: true })
  featureTelegramBackup?: boolean;

  @ApiPropertyOptional({ example: true })
  featureAiAdvisor?: boolean;

  @ApiPropertyOptional({ example: true })
  featureOutsideOrders?: boolean;
}

export class SiteSingleResponseDto {
  @ApiProperty({ type: () => SiteResponseDto })
  data: SiteResponseDto;
}

export class PublicMenuItemDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  description: string;

  @ApiProperty()
  price: number;

  @ApiProperty()
  currencyCode: string;

  @ApiPropertyOptional()
  imageUrl?: string | null;

  @ApiProperty()
  categoryId: string;

  @ApiProperty()
  categoryName: string;

  @ApiProperty()
  soldOut: boolean;
}

export class PublicSiteResponseDto {
  @ApiProperty()
  slug: string;

  @ApiProperty()
  tenantName: string;

  @ApiPropertyOptional()
  branchName?: string | null;

  @ApiProperty({ type: () => SiteThemeDto })
  theme: SiteThemeDto;

  @ApiProperty()
  data: Record<string, unknown>;

  @ApiPropertyOptional()
  phone?: string | null;

  @ApiPropertyOptional()
  email?: string | null;

  @ApiPropertyOptional()
  city?: string | null;

  @ApiPropertyOptional()
  address?: string | null;

  @ApiPropertyOptional()
  hours?: string | null;

  @ApiPropertyOptional({ type: () => TenantProfileDto })
  profile?: TenantProfileDto;

  @ApiProperty({ type: () => [PublicMenuItemDto] })
  menuItems: PublicMenuItemDto[];
}

export class PublicSiteSingleResponseDto {
  @ApiProperty({ type: () => PublicSiteResponseDto })
  data: PublicSiteResponseDto;
}
