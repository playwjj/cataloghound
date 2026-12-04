import { Module } from '@nestjs/common';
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
  controllers: [
    AttributesController,
    CategoriesController,
    ProductsController,
    VariantsController,
    MediaController,
  ],
  providers: [AttributesService, CategoriesService, ProductsService, MediaService],
  exports: [ProductsService],
})
export class CatalogModule {}
