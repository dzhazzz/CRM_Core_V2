import { Module } from '@nestjs/common';
import { ConfigModule } from '../config/config.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { PermissionsModule } from '../permissions/permissions.module.js';
import { EntitiesController } from './entities.controller.js';
import { EntitiesService } from './entities.service.js';
import { FieldsController } from './fields.controller.js';
import { FieldsService } from './fields.service.js';
import { RecordsController } from './records.controller.js';
import { RecordsService } from './records.service.js';

@Module({
  imports: [ConfigModule, DatabaseModule, PermissionsModule],
  controllers: [EntitiesController, FieldsController, RecordsController],
  providers: [EntitiesService, FieldsService, RecordsService],
})
export class EntitiesModule {}
