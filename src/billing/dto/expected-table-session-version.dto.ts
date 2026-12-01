import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Min } from 'class-validator';

/** Table-session bill request / generate body. */
export class ExpectedTableSessionVersionDto {
  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedTableSessionVersion: number;
}

/** Room-session bill request body. */
export class ExpectedRoomSessionVersionDto {
  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedRoomSessionVersion: number;
}

/** Outside-order bill request body. */
export class ExpectedOutsideOrderVersionDto {
  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedOutsideOrderVersion: number;
}

/**
 * Cashier generate-bill body: exactly one of the expected versions
 * (matches the session type on the BillRequest).
 */
export class ExpectedSessionVersionDto {
  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedTableSessionVersion?: number;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedRoomSessionVersion?: number;

  @ApiPropertyOptional({ example: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedOutsideOrderVersion?: number;
}
