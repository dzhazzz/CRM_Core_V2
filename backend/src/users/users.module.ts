import { Module } from '@nestjs/common';
import { ConfigModule } from '../config/config.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { FileStorageModule } from '../file-storage/file-storage.module.js';
import { PermissionsModule } from '../permissions/permissions.module.js';
import { UsersController } from './users.controller.js';
import { UsersListService } from './users-list.service.js';
import { UsersCreateService } from './users-create.service.js';
import { UsersProfileController } from './users-profile.controller.js';
import { UsersProfileService } from './users-profile.service.js';

@Module({
  imports: [ConfigModule, DatabaseModule, FileStorageModule, PermissionsModule],
  controllers: [UsersController, UsersProfileController],
  providers: [UsersListService, UsersCreateService, UsersProfileService],
})
export class UsersModule {}
