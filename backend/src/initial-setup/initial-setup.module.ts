import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { FileStorageModule } from '../file-storage/file-storage.module.js';
import { InitialSetupController } from './initial-setup.controller.js';
import { InitialSetupService } from './initial-setup.service.js';

@Module({
  imports: [DatabaseModule, FileStorageModule],
  controllers: [InitialSetupController],
  providers: [InitialSetupService],
})
export class InitialSetupModule {}
