import { Module } from '@nestjs/common';
import { InventoryModule } from '../inventory/inventory.module.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { QualityModule } from '../quality/quality.module.js';
import { AttributesService } from './attributes.service.js';
import {
  AttributesController,
  CategoriesController,
  MediaController,
  ProductsController,
  VariantsController,
} from './catalog.controllers.js';
import { CategoriesService } from './categories.service.js';
import { MediaService } from './media.service.js';
import { ProductsService } from './products.service.js';

@Module({
  imports: [InventoryModule, PricingModule, QualityModule],
  controllers: [
    AttributesController,
    CategoriesController,
    ProductsController,
    VariantsController,
    MediaController,
  ],
  providers: [AttributesService, CategoriesService, ProductsService, MediaService],
  exports: [ProductsService, MediaService, CategoriesService],
})
export class CatalogModule {}
