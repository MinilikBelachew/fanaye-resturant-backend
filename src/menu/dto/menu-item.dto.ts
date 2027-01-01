import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsNumberString,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class ModifierOptionInputDto {
  @ApiProperty()
  @IsString()
  @MaxLength(120)
  name: string;

  @ApiPropertyOptional({ example: '0.00' })
  @IsOptional()
  @IsNumberString()
  priceDelta?: string;
}

export class ModifierGroupInputDto {
  @ApiProperty()
  @IsString()
  @MaxLength(120)
  name: string;

  @ApiPropertyOptional({ enum: ['included', 'extra', 'choice'] })
  @IsOptional()
  @IsIn(['included', 'extra', 'choice'])
  kind?: 'included' | 'extra' | 'choice';

  @ApiProperty({ type: [ModifierOptionInputDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ModifierOptionInputDto)
  options: ModifierOptionInputDto[];
}

export class RecipeLineInputDto {
  @ApiProperty()
  @IsUUID()
  ingredientId: string;

  @ApiProperty({ example: 0.25 })
  @Type(() => Number)
  @IsNumber()
  @Min(0.0001)
  quantityPerServing: number;

  @ApiPropertyOptional({
    example: 'g',
    description:
      'Unit of quantityPerServing (e.g. g while the ingredient is stocked in kg); defaults to the ingredient stock unit',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  unit?: string;
}

export class CreateMenuItemDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  menuId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({
    description: 'Find or create category by name when categoryId omitted',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  categoryName?: string;

  @ApiProperty()
  @IsString()
  @MaxLength(180)
  name: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ApiProperty({ example: '250.00' })
  @IsNumberString()
  price: string;

  @ApiPropertyOptional({ example: 'ETB' })
  @IsOptional()
  @IsString()
  @MaxLength(3)
  currencyCode?: string;

  @ApiPropertyOptional({
    description:
      'False = packaging / charge-only item. No kitchen station or ticket.',
    default: true,
  })
  @IsOptional()
  @IsBoolean()
  requiresPreparation?: boolean;

  @ApiPropertyOptional()
  @ValidateIf((dto: CreateMenuItemDto) => dto.requiresPreparation !== false)
  @IsUUID()
  preparationStationId?: string;

  @ApiPropertyOptional({ example: 12 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedPrepMinutes?: number;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  periodIds?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  modifierGroupIds?: string[];

  @ApiPropertyOptional({ type: [ModifierGroupInputDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ModifierGroupInputDto)
  modifierGroups?: ModifierGroupInputDto[];

  @ApiPropertyOptional({
    description: 'false = sold out / not active on floor',
  })
  @IsOptional()
  @IsBoolean()
  available?: boolean;

  @ApiPropertyOptional({
    description: 'Client-only image key (burger, pizza, …)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  imageKey?: string;

  @ApiPropertyOptional({
    description: 'Uploaded file id from POST /files/upload',
  })
  @IsOptional()
  @IsUUID()
  imageFileId?: string;

  @ApiPropertyOptional({ type: [RecipeLineInputDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RecipeLineInputDto)
  recipeLines?: RecipeLineInputDto[];

  @ApiPropertyOptional({
    description: 'Dietary / guest-filter tag for this dish (tenant-defined)',
    example: 'FASTING',
    nullable: true,
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  badge?: string | null;
}

export class UpdateMenuItemDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(180)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ApiPropertyOptional({ example: '250.00' })
  @IsOptional()
  @IsNumberString()
  price?: string;

  @ApiPropertyOptional({
    description:
      'False = packaging / charge-only item. No kitchen station or ticket.',
  })
  @IsOptional()
  @IsBoolean()
  requiresPreparation?: boolean;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  preparationStationId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  categoryName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedPrepMinutes?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  available?: boolean;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion?: number;

  @ApiPropertyOptional({ type: [ModifierGroupInputDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ModifierGroupInputDto)
  modifierGroups?: ModifierGroupInputDto[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  modifierGroupIds?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(40)
  imageKey?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  imageFileId?: string | null;

  @ApiPropertyOptional({ type: [RecipeLineInputDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => RecipeLineInputDto)
  recipeLines?: RecipeLineInputDto[];

  @ApiPropertyOptional({
    description: 'Dietary / guest-filter tag for this dish (tenant-defined)',
    example: 'Halal',
    nullable: true,
  })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  badge?: string | null;

  @ApiPropertyOptional({
    description:
      'VIP surcharge % override. Null = inherit house default; 0 = no VIP surcharge for this item.',
    nullable: true,
    example: 30,
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(500)
  vipPercent?: number | null;
}

export class UpdateDefaultVipPercentDto {
  @ApiProperty({ example: 30, description: 'House-wide VIP surcharge %' })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(500)
  defaultVipPercent: number;
}

export class CreateModifierGroupDto extends ModifierGroupInputDto {}
