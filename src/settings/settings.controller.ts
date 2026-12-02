import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Patch,
  Param,
  UseGuards,
} from '@nestjs/common';
import { SettingsService, GlobalSettingsData } from './settings.service';
import {
  UpdateSettingsBodyDto,
  SendTestEmailDto,
  PatchSettingBodyDto,
} from './dto/update-settings.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard, Roles } from '../common/guards/roles.guard';
import { Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CurrentUser } from '../common/decorators/user.decorator';
import { CACHE_TTL, RedisCacheService } from '../common/cache/redis-cache.service';

@Controller(['settings', 'super-admin/settings'])
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN, Role.SCHOOL_ADMIN)
export class SettingsController {
  constructor(
    private readonly settingsService: SettingsService,
    private readonly prisma: PrismaService,
    private readonly cache: RedisCacheService,
  ) {}

  @Get()
  async findAll(@CurrentUser() user: any) {
    if (user?.role === Role.SCHOOL_ADMIN) {
      const schoolId =
        user?.schoolId ||
        (await this.prisma.school.findFirst({ select: { id: true } }))?.id;
      const cacheKey = `settings:school:${schoolId || 'default'}`;

      return this.cache.getOrSet(
        cacheKey,
        async () => {
          const schoolSelect = {
            id: true,
            name: true,
            address: true,
            email: true,
            phone: true,
            code: true,
          };
          const school = schoolId
            ? await this.prisma.school.findUnique({
                where: { id: schoolId },
                select: schoolSelect,
              })
            : await this.prisma.school.findFirst({ select: schoolSelect });

          return {
            institutionName: school?.name || 'Vidya Mandir Senior Secondary School',
            address: school?.address || 'Plot 42, Knowledge Park, Mansarovar, Jaipur, Rajasthan',
            contactEmail: school?.email || 'contact@vidyamandir.edu.in',
            phone: school?.phone || '0141-2789100',
            accreditationNo: 'CBSE-AFF-2024-RJ092',
            currency: 'INR',
            currencySymbol: '₹',
            academicYear: '2026-2027',
            schoolCode: school?.code || 'VMSSS-JPR',
            id: school?.id || schoolId,
          };
        },
        CACHE_TTL.SETTINGS_SECONDS,
      );
    }
    return this.settingsService.findAll();
  }

  @Get('academic-years')
  async getAcademicYears() {
    return this.cache.getOrSet(
      'settings:academic-years',
      async () => [
        { id: '1', name: '2026-2027', startDate: '2026-04-01', endDate: '2027-03-31', isActive: true },
        { id: '2', name: '2025-2026', startDate: '2025-04-01', endDate: '2026-03-31', isActive: false },
      ],
      CACHE_TTL.SETTINGS_SECONDS,
    );
  }

  @Put()
  async updateAll(@CurrentUser() user: any, @Body() body: UpdateSettingsBodyDto) {
    if (user?.role === Role.SCHOOL_ADMIN) {
      const schoolId =
        user?.schoolId ||
        (await this.prisma.school.findFirst({ select: { id: true } }))?.id;
      if (schoolId) {
        const updated = await this.prisma.school.update({
          where: { id: schoolId },
          data: {
            ...(body.institutionName ? { name: body.institutionName } : {}),
            ...(body.address ? { address: body.address } : {}),
            ...(body.contactEmail ? { email: body.contactEmail } : {}),
            ...(body.phone ? { phone: body.phone } : {}),
          },
          select: {
            id: true,
            name: true,
            address: true,
            email: true,
            phone: true,
            code: true,
          },
        });
        await this.cache.del(`settings:school:${schoolId}`, 'settings:school:default');
        return {
          institutionName: updated.name,
          address: updated.address,
          contactEmail: updated.email,
          phone: updated.phone,
          accreditationNo: body.accreditationNo || 'CBSE-AFF-2024-RJ092',
          currency: body.currency || 'INR',
          currencySymbol: '₹',
          academicYear: '2026-2027',
          schoolCode: updated.code,
          id: updated.id,
        };
      }
    }
    return this.settingsService.updateAll(body);
  }

  @Post()
  @Roles(Role.SUPER_ADMIN)
  saveSettings(@Body() body: UpdateSettingsBodyDto) {
    return this.settingsService.updateAll(body as Partial<GlobalSettingsData>);
  }

  @Post('test-email')
  @Roles(Role.SUPER_ADMIN)
  sendTestEmail(@Body() body: SendTestEmailDto) {
    return this.settingsService.sendTestEmail(body.email);
  }

  @Post('backup-db')
  @Roles(Role.SUPER_ADMIN)
  backupDb() {
    return this.settingsService.backupDb();
  }

  @Post('clear-cache')
  @Roles(Role.SUPER_ADMIN)
  clearCache() {
    return this.settingsService.clearCache();
  }

  @Get(':key')
  @Roles(Role.SUPER_ADMIN)
  findOne(@Param('key') key: string) {
    return this.settingsService.findOne(key);
  }

  @Patch(':key')
  @Roles(Role.SUPER_ADMIN)
  update(@Param('key') key: string, @Body() body: PatchSettingBodyDto) {
    return this.settingsService.update(key, body.value ?? body.data ?? body);
  }
}

