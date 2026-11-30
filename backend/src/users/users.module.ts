import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { PermissionsModule } from '../permissions/permissions.module.js';
import { UsersController } from './users.controller.js';
import { UsersListService } from './users-list.service.js';

@Module({
  imports: [DatabaseModule, PermissionsModule],
  controllers: [UsersController],
  providers: [UsersListService],
})
export class UsersModule {}
