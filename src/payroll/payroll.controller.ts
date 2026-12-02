import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PayrollService, DisburseSalaryDto } from './payroll.service';
import { ListPayrollDto } from './dto/list-payroll.dto';
import { PaginationDto } from '../common/utils/pagination.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../common/guards/roles.guard';
import { CurrentUser } from '../common/decorators/user.decorator';
import { Role } from '@prisma/client';

@Controller('payroll')
@UseGuards(JwtAuthGuard, RolesGuard)
export class PayrollController {
  constructor(private readonly payrollService: PayrollService) {}

  @Get()
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  async getDashboard(
    @CurrentUser() user: any,
    @Query() listPayrollDto: ListPayrollDto,
  ) {
    return this.payrollService.getPayrollDashboard(user, listPayrollDto);
  }

  @Get('staff')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  async getStaffList(
    @CurrentUser() user: any,
    @Query() paginationDto: PaginationDto,
  ) {
    return this.payrollService.getStaffList(user, paginationDto);
  }

  @Post('disburse')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  async disburse(
    @CurrentUser() user: any,
    @Body() dto: DisburseSalaryDto,
  ) {
    return this.payrollService.disburseOrSave(user, dto);
  }
}
