import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

function toOptInt({ value }: { value: unknown }) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export class ListCreditCustomersQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  q?: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'BLOCKED', 'ALL'])
  status?: 'ACTIVE' | 'BLOCKED' | 'ALL';

  @IsOptional()
  @Transform(toOptInt)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Transform(toOptInt)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class CreateCreditCustomerDto {
  @IsIn(['PERSON', 'COMPANY'])
  customerType!: 'PERSON' | 'COMPANY';

  @IsString()
  @MinLength(2)
  @MaxLength(160)
  name!: string;

  @IsString()
  @MinLength(5)
  @MaxLength(40)
  phone!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  tinNumber?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  creditLimit?: number;
}

export class UpdateCreditCustomerDto {
  @IsOptional()
  @IsIn(['PERSON', 'COMPANY'])
  customerType?: 'PERSON' | 'COMPANY';

  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  name?: string;

  @IsOptional()
  @IsString()
  @MinLength(5)
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  tinNumber?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  creditLimit?: number | null;

  @IsOptional()
  @IsIn(['ACTIVE', 'BLOCKED'])
  status?: 'ACTIVE' | 'BLOCKED';
}

export class ListCreditBillsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  q?: string;

  @IsOptional()
  @IsIn(['PENDING_APPROVAL', 'UNASSIGNED', 'ON_CREDIT', 'SETTLED', 'OPEN', 'ALL'])
  status?:
    | 'PENDING_APPROVAL'
    | 'UNASSIGNED'
    | 'ON_CREDIT'
    | 'SETTLED'
    | 'OPEN'
    | 'ALL';

  @IsOptional()
  @Transform(toOptInt)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Transform(toOptInt)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ListCreditApprovalsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  q?: string;

  @IsOptional()
  @IsIn(['PENDING', 'APPROVED', 'REJECTED', 'ALL'])
  status?: 'PENDING' | 'APPROVED' | 'REJECTED' | 'ALL';

  @IsOptional()
  @Transform(toOptInt)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Transform(toOptInt)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class MarkBillCreditDto {
  @IsOptional()
  @IsUUID()
  creditCustomerId?: string;
}

export class ConnectBillCreditDto {
  @IsUUID()
  creditCustomerId!: string;
}

export class DecideCreditApprovalDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
