import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumberString,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CashPaymentDto {
  @ApiProperty({ example: '280.00' })
  @IsNumberString()
  amount: string;

  @ApiProperty({ example: '300.00' })
  @IsNumberString()
  cashTendered: string;

  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedBillVersion: number;
}

export class TransferPaymentDto {
  @ApiProperty({ example: '280.00' })
  @IsNumberString()
  amount: string;

  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedBillVersion: number;

  @ApiProperty({ enum: ['TELEBIRR', 'BANK'] })
  @IsIn(['TELEBIRR', 'BANK'])
  transferChannel: 'TELEBIRR' | 'BANK';

  @ApiProperty({
    description: 'Uploaded receipt file id from POST /files/upload',
  })
  @IsUUID()
  fileId: string;

  @ApiPropertyOptional({
    description:
      'Optional if the receipt photo is sent. CBE Receipt ID or Telebirr txn number.',
    example: 'DJ58FLU9JE',
  })
  @IsOptional()
  @IsString()
  @MinLength(4)
  @MaxLength(128)
  reference?: string;

  @ApiPropertyOptional({
    example: 'cbe',
    description:
      'Payment bank catalog key for Verify.ET / settle. Defaults from transferChannel.',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[a-z][a-z0-9_]*$/)
  @MaxLength(40)
  bankProvider?: string;

  @ApiPropertyOptional({
    description: 'Required for Bank of Abyssinia (5 digits) and legacy CBE FT.',
  })
  @IsOptional()
  @Matches(/^\d{5,8}$/)
  accountSuffix?: string;

  @ApiPropertyOptional({
    description: 'Phone for CBE Birr verification (09… or 251…).',
  })
  @IsOptional()
  @Matches(/^(0|251)\d{9}$/)
  phoneNumber?: string;

  @ApiPropertyOptional({
    description:
      'Allow settling with uploaded receipt photo when bank verifiers are unreachable (503).',
  })
  @IsOptional()
  @IsBoolean()
  allowUnverifiedFallback?: boolean;
}

export class VerifyTransferDto {
  @ApiProperty({ enum: ['ACCEPTED', 'REJECTED'] })
  @IsIn(['ACCEPTED', 'REJECTED'])
  decision: 'ACCEPTED' | 'REJECTED';

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^[\s\S]{0,500}$/)
  note?: string;
}

export class CorrectPaymentChannelDto {
  @ApiProperty({ enum: ['CASH', 'TRANSFER'] })
  @IsIn(['CASH', 'TRANSFER'])
  method: 'CASH' | 'TRANSFER';

  @ApiPropertyOptional({
    example: 'cbe',
    description:
      'Active payment bank catalog key when method is TRANSFER (e.g. cbe, telebirr, awash).',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[a-z][a-z0-9_]*$/)
  @MaxLength(40)
  bankProvider?: string;

  @ApiPropertyOptional({ enum: ['TELEBIRR', 'BANK'] })
  @IsOptional()
  @IsIn(['TELEBIRR', 'BANK'])
  transferChannel?: 'TELEBIRR' | 'BANK';

  @ApiPropertyOptional({
    description: 'Optional uploaded receipt file ID from POST /files/upload.',
  })
  @IsOptional()
  @IsUUID()
  fileId?: string;

  @ApiPropertyOptional({
    description: 'Optional transfer reference / receipt number.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  reference?: string;

  @ApiPropertyOptional({
    description: 'Optional bank-received amount (>= bill payment amount).',
    example: '1000.00',
  })
  @IsOptional()
  @IsNumberString()
  verifiedAmount?: string;

  @ApiProperty({ example: 'Waiter recorded Cash by mistake instead of CBE' })
  @IsString()
  @MinLength(2)
  @MaxLength(500)
  reason: string;
}
