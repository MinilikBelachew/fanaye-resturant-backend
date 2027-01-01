import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AdminModifierOptionDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  priceDelta: string;

  @ApiProperty()
  currencyCode: string;
}

export class AdminModifierGroupDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  kind: 'included' | 'extra' | 'choice';

  @ApiProperty()
  minSelections: number;

  @ApiProperty()
  maxSelections: number;

  @ApiProperty()
  required: boolean;

  @ApiProperty({ type: [AdminModifierOptionDto] })
  options: AdminModifierOptionDto[];
}

export class AdminRecipeLineDto {
  @ApiProperty()
  ingredientId: string;

  @ApiPropertyOptional()
  ingredientName?: string;

  @ApiPropertyOptional()
  unit?: string;

  @ApiPropertyOptional()
  ingredientUnit?: string;

  @ApiProperty()
  quantityPerServing: number;
}

export class AdminMenuItemDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  menuId: string;

  @ApiProperty()
  name: string;

  @ApiPropertyOptional()
  description: string | null;

  @ApiProperty()
  price: string;

  @ApiProperty()
  currencyCode: string;

  @ApiProperty()
  soldOut: boolean;

  @ApiProperty()
  available: boolean;

  @ApiPropertyOptional()
  categoryId: string | null;

  @ApiProperty()
  categoryName: string;

  @ApiProperty()
  requiresPreparation: boolean;

  @ApiPropertyOptional({ nullable: true })
  preparationStationId: string | null;

  @ApiProperty()
  stationName: string;

  @ApiPropertyOptional()
  expectedPrepMinutes: number | null;

  @ApiProperty()
  status: string;

  @ApiProperty()
  version: number;

  @ApiPropertyOptional()
  imageKey: string | null;

  @ApiPropertyOptional()
  imageFileId: string | null;

  @ApiPropertyOptional()
  imageUrl: string | null;

  @ApiPropertyOptional({ nullable: true })
  badge: string | null;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Null = inherit TenantSettings.defaultVipPercent',
  })
  vipPercent: string | null;

  @ApiProperty({ type: [AdminModifierGroupDto] })
  modifierGroups: AdminModifierGroupDto[];

  @ApiProperty({ type: [AdminRecipeLineDto] })
  recipeLines: AdminRecipeLineDto[];

  @ApiProperty()
  hasRecipe: boolean;
}

export class VipPricingItemDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  price: string;

  @ApiProperty()
  currencyCode: string;

  @ApiProperty()
  categoryName: string;

  @ApiPropertyOptional({ nullable: true })
  vipPercent: string | null;

  @ApiProperty({
    description: 'Resolved % used at VIP tables (override or house default)',
  })
  effectiveVipPercent: string;
}

export class VipPricingResponseDto {
  @ApiProperty()
  defaultVipPercent: string;

  @ApiProperty({ type: [VipPricingItemDto] })
  items: VipPricingItemDto[];
}

export class AdminMenuItemListResponseDto {
  @ApiProperty({ type: [AdminMenuItemDto] })
  data: AdminMenuItemDto[];

  @ApiPropertyOptional()
  pagination?: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };

  @ApiPropertyOptional()
  counts?: {
    total: number;
    available: number;
    soldOut: number;
  };
}

export class AdminMenuItemResponseDto {
  @ApiProperty({ type: AdminMenuItemDto })
  data: AdminMenuItemDto;
}

export class AdminStationDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiPropertyOptional()
  code: string | null;

  @ApiProperty()
  status: string;
}

export class AdminCategoryDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  sortOrder: number;
}

export class AdminMenuMetaDto {
  @ApiProperty()
  menuId: string;

  @ApiPropertyOptional()
  defaultPeriodId: string | null;

  @ApiProperty({ type: [AdminStationDto] })
  stations: AdminStationDto[];

  @ApiProperty({ type: [AdminCategoryDto] })
  categories: AdminCategoryDto[];
}

export class AdminMenuMetaResponseDto {
  @ApiProperty({ type: AdminMenuMetaDto })
  data: AdminMenuMetaDto;
}

export class AdminModifierGroupListResponseDto {
  @ApiProperty({ type: [AdminModifierGroupDto] })
  data: AdminModifierGroupDto[];
}

export class AdminModifierGroupResponseDto {
  @ApiProperty({ type: AdminModifierGroupDto })
  data: AdminModifierGroupDto;
}
