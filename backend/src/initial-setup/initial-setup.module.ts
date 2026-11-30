import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { FileStorageClient } from '../file-storage/file-storage.client.js';
import { InitialSetupController } from './initial-setup.controller.js';
import { InitialSetupService } from './initial-setup.service.js';

@Module({
  imports: [DatabaseModule],
  controllers: [InitialSetupController],
  providers: [
    InitialSetupService,
    { provide: FileStorageClient, useFactory: () => FileStorageClient.fromSecretFile() },
  ],
})
export class InitialSetupModule {}
