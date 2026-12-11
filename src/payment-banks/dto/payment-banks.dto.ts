import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class PaymentBankDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ example: 'cbe' })
  key: string;

  @ApiProperty({ example: 'CBE' })
  label: string;

  @ApiProperty({ example: 'BANK', enum: ['BANK', 'TELEBIRR'] })
  transferChannelHint: string;

  @ApiProperty()
  verifierSupported: boolean;

  @ApiProperty()
  sortOrder: number;

  @ApiProperty()
  active: boolean;
}

export class CreatePaymentBankDto {
  @ApiProperty({ example: 'cbe' })
  @IsString()
  @MinLength(2)
  @MaxLength(40)
  @Matches(/^[a-z][a-z0-9_]*$/)
  key: string;

  @ApiProperty({ example: 'CBE' })
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  label: string;

  @ApiPropertyOptional({ enum: ['BANK', 'TELEBIRR'], default: 'BANK' })
  @IsOptional()
  @IsIn(['BANK', 'TELEBIRR'])
  transferChannelHint?: 'BANK' | 'TELEBIRR';

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  verifierSupported?: boolean;

  @ApiPropertyOptional({ default: 100 })
  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class UpdatePaymentBankDto {
  @ApiPropertyOptional({ example: 'CBE' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  label?: string;

  @ApiPropertyOptional({ enum: ['BANK', 'TELEBIRR'] })
  @IsOptional()
  @IsIn(['BANK', 'TELEBIRR'])
  transferChannelHint?: 'BANK' | 'TELEBIRR';

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  verifierSupported?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class UpdateTenantPaymentBanksDto {
  @ApiProperty({ type: [String], example: ['cbe', 'telebirr', 'other'] })
  @IsArray()
  @IsString({ each: true })
  enabledPaymentBankKeys: string[];
}

export class UpdateBranchPaymentBanksDto {
  @ApiPropertyOptional({
    type: [String],
    nullable: true,
    description:
      'Null or omit to clear override and inherit tenant. Empty array rejected.',
  })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  enabledPaymentBankKeys?: string[] | null;
}
