import { Module } from '@nestjs/common';
import { InventoryController, LocationsController } from './inventory.controller.js';
import { InventoryService } from './inventory.service.js';
import { LocationsService } from './locations.service.js';

@Module({
  controllers: [LocationsController, InventoryController],
  providers: [InventoryService, LocationsService],
  exports: [InventoryService],
})
export class InventoryModule {}
