import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
} from '@nestjs/common';
import { LicensesService } from './licenses.service';
import { ListLicensesDto } from './dto/list-licenses.dto';
import { CreateLicenseDto, UpdateLicenseDto } from './dto/manage-license.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../../common/guards/roles.guard';
import { Role } from '@prisma/client';

@Controller('super-admin/licenses')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
export class LicensesController {
  constructor(private readonly licensesService: LicensesService) {}

  @Get()
  findAll(@Query() listLicensesDto: ListLicensesDto) {
    return this.licensesService.findAll(
      listLicensesDto.search,
      listLicensesDto.plan,
      listLicensesDto,
    );
  }

  @Get('stats')
  getStats() {
    return this.licensesService.getStats();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.licensesService.findOne(id);
  }

  @Post()
  create(@Body() body: CreateLicenseDto) {
    return this.licensesService.create(body);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() body: UpdateLicenseDto) {
    return this.licensesService.update(id, body);
  }

  @Post(':id/renew')
  renew(@Param('id') id: string) {
    return this.licensesService.renew(id);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.licensesService.remove(id);
  }
}
