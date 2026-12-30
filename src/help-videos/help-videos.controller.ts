import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Request,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import {
  CreateHelpVideoDto,
  UpdateHelpVideoDto,
} from './dto/help-videos.dto';
import { HelpVideosService } from './help-videos.service';

@ApiTags('Help Videos')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'help/videos',
  version: '1',
})
export class HelpVideosController {
  constructor(private readonly helpVideosService: HelpVideosService) {}

  @Get()
  @ApiOkResponse({
    description: 'List active tutorial videos visible to the signed-in role.',
  })
  listForCurrentRole(@Request() request: { user?: { id?: string } }) {
    const id = request?.user?.id;
    if (!id) throw new UnauthorizedException();
    return this.helpVideosService.listForStaff(String(id));
  }
}

@ApiTags('Super Admin Help Videos')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({
  path: 'super-admin/help-videos',
  version: '1',
})
export class SuperAdminHelpVideosController {
  constructor(private readonly helpVideosService: HelpVideosService) {}

  private requireUserId(request: { user?: { id?: string } }): string {
    const id = request?.user?.id;
    if (!id) throw new UnauthorizedException();
    return String(id);
  }

  @Get()
  @ApiOkResponse({ description: 'List all help tutorial videos.' })
  listAll(@Request() request: { user?: { id?: string } }) {
    return this.helpVideosService.listForSuperAdmin(this.requireUserId(request));
  }

  @Post()
  @ApiOkResponse({ description: 'Create a help tutorial video.' })
  create(
    @Request() request: { user?: { id?: string } },
    @Body() dto: CreateHelpVideoDto,
  ) {
    return this.helpVideosService.create(this.requireUserId(request), dto);
  }

  @Post('seed-defaults')
  @ApiOkResponse({
    description: 'Insert missing default playlist tutorial videos.',
  })
  seedDefaults(@Request() request: { user?: { id?: string } }) {
    return this.helpVideosService.seedMissingDefaults(
      this.requireUserId(request),
    );
  }

  @Patch(':id')
  @ApiOkResponse({ description: 'Update a help tutorial video.' })
  update(
    @Request() request: { user?: { id?: string } },
    @Param('id') id: string,
    @Body() dto: UpdateHelpVideoDto,
  ) {
    return this.helpVideosService.update(this.requireUserId(request), id, dto);
  }

  @Delete(':id')
  @ApiOkResponse({ description: 'Delete a help tutorial video.' })
  remove(
    @Request() request: { user?: { id?: string } },
    @Param('id') id: string,
  ) {
    return this.helpVideosService.remove(this.requireUserId(request), id);
  }
}
