import { Controller, Get, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { Roles, RolesGuard } from '../guards/roles.guard';
import { R2StorageService } from './r2-storage.service';

@Controller('storage')
@UseGuards(JwtAuthGuard, RolesGuard)
export class StorageController {
  constructor(private readonly r2Storage: R2StorageService) {}

  @Get('status')
  @Roles(Role.SCHOOL_ADMIN, Role.SUPER_ADMIN)
  async getStatus() {
    const status = this.r2Storage.getStatus();
    const health = await this.r2Storage.ping();
    return {
      ...status,
      ...health,
    };
  }
}
