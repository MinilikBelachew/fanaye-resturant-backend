import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CreateLeaveRequestDto } from './dto/hr.dto';
import { HrService } from './hr.service';
import { PayrollService } from './payroll.service';

@ApiTags('My HR')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'))
@Controller({ path: 'me/hr', version: '1' })
export class MeHrController {
  constructor(
    private readonly hr: HrService,
    private readonly payroll: PayrollService,
  ) {}

  @Get('leave')
  listMyLeave(@Request() req) {
    return this.hr.listMyLeave(String(req.user.id));
  }

  @Post('leave')
  requestMyLeave(@Request() req, @Body() dto: CreateLeaveRequestDto) {
    return this.hr.requestMyLeave(String(req.user.id), dto);
  }

  @Patch('leave/:id/cancel')
  cancelMyLeave(@Request() req, @Param('id', ParseUUIDPipe) id: string) {
    return this.hr.cancelMyLeave(String(req.user.id), id);
  }

  @Get('payslips')
  listMyPayslips(
    @Request() req,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.payroll.listMyPayslips(
      String(req.user.id),
      page ? Number(page) : undefined,
      limit ? Number(limit) : undefined,
    );
  }
}
