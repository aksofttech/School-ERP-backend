import {
  Controller,
  Get,
  Patch,
  Param,
  UseGuards,
  Request,
  Query,
} from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { PaginationDto } from '../common/utils/pagination.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';

@Controller('notifications')
@UseGuards(JwtAuthGuard)
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  /**
   * Get recent notifications for the logged-in user (paginated, max 50)
   */
  @Get()
  async findAll(@Request() req, @Query() paginationDto: PaginationDto) {
    return this.notificationsService.findAll(req.user.userId, paginationDto);
  }

  /**
   * Get unread notifications for the bell icon (paginated, max 50)
   */
  @Get('unread')
  async findAllUnread(@Request() req, @Query() paginationDto: PaginationDto) {
    return this.notificationsService.findAllUnread(req.user.userId, paginationDto);
  }

  /**
   * Mark a notification as read
   */
  @Patch(':id/read')
  async markAsRead(@Param('id') id: string, @Request() req) {
    return this.notificationsService.markAsRead(id, req.user.userId);
  }

  /**
   * Mark all notifications as read
   */
  @Patch('read-all')
  async markAllAsRead(@Request() req) {
    return this.notificationsService.markAllAsRead(req.user.userId);
  }
}
