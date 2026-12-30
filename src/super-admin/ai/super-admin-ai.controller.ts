import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Request,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import {
  SuperAdminAiChatRequestDto,
  SuperAdminAiChatResponseDto,
} from '../dto/super-admin-ai.dto';
import { SuperAdminAiService } from './super-admin-ai.service';

@ApiTags('Super admin AI')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'super-admin/ai',
  version: '1',
})
export class SuperAdminAiController {
  constructor(private readonly superAdminAi: SuperAdminAiService) {}

  @Post('chat')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: SuperAdminAiChatResponseDto })
  chat(
    @Request() request: { user?: { id?: string } },
    @Body() dto: SuperAdminAiChatRequestDto,
  ): Promise<SuperAdminAiChatResponseDto> {
    const userId = request?.user?.id ? String(request.user.id) : '';
    if (!userId) {
      throw new UnauthorizedException();
    }
    return this.superAdminAi.chat(userId, dto);
  }
}
