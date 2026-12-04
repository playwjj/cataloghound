<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { api } from '../api';
import { t } from '../i18n';
import { can } from '../session';

const stats = ref<Record<string, number> | null>(null);

onMounted(async () => {
  if (can('catalog.read')) stats.value = await api.get('/stats');
});

const tiles = [
  { key: 'products', label: 'Products', to: '/products' },
  { key: 'published', label: 'Published', to: '/products?status=published' },
  { key: 'withUnpublishedChanges', label: 'Unpublished changes', to: '/products?hasUnpublishedChanges=true' },
  { key: 'skus', label: 'Active SKUs', to: '/products' },
  { key: 'categories', label: 'Categories', to: '/categories' },
  { key: 'averageCompleteness', label: 'Average completeness', to: '/products?sort=completeness', suffix: '%' },
];
</script>

<template>
  <div>
    <div class="page-header"><h2>{{ t('Dashboard') }}</h2></div>
    <el-row v-if="stats" :gutter="16">
      <el-col v-for="tile in tiles" :key="tile.key" :xs="12" :sm="8" :lg="4">
        <router-link :to="tile.to" class="tile-link">
          <el-card shadow="hover" class="tile">
            <div class="muted">{{ t(tile.label) }}</div>
            <div class="num">{{ stats[tile.key] }}{{ tile.suffix ?? '' }}</div>
          </el-card>
        </router-link>
      </el-col>
    </el-row>
    <el-empty v-else :description="t('Welcome to CatalogHound')" />
  </div>
</template>

<style scoped>
.tile {
  margin-bottom: 16px;
}
.tile-link {
  text-decoration: none;
}
.num {
  font-size: 28px;
  font-weight: 600;
  margin-top: 6px;
  font-variant-numeric: tabular-nums;
}
</style>
