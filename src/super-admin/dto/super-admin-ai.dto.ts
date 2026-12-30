import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export class SuperAdminAiMessageDto {
  @ApiProperty({ enum: ['user', 'assistant'] })
  @IsIn(['user', 'assistant'])
  role: 'user' | 'assistant';

  @ApiProperty()
  @IsString()
  @MaxLength(16000)
  content: string;
}

export class SuperAdminAiChatRequestDto {
  @ApiProperty({
    example:
      'What are today daily sales for Abebe restaurant, and if there is a mismatch, how much is Cash vs Telebirr?',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4000)
  message: string;

  @ApiPropertyOptional({ type: [SuperAdminAiMessageDto] })
  @IsArray()
  @IsOptional()
  @ValidateNested({ each: true })
  @Type(() => SuperAdminAiMessageDto)
  history?: SuperAdminAiMessageDto[];

  @ApiPropertyOptional({
    description:
      'Optional restaurant filter selected in the UI. When omitted, searches across all restaurants.',
  })
  @IsOptional()
  @IsUUID()
  tenantId?: string;
}

export class SuperAdminAiChatResponseDto {
  @ApiProperty()
  reply: string;

  @ApiPropertyOptional({ type: [String] })
  toolsUsed?: string[];

  @ApiPropertyOptional()
  toolRounds?: number;
}
