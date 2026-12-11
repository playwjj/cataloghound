<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { api, errorText, type Page } from '../api';
import { showError } from '../errors';
import { fmtDate } from '../format';
import { t } from '../i18n';
import { can } from '../session';

const q = reactive({ q: '', page: 1, pageSize: 40 });
const page = ref<Page<any>>({ data: [], page: 1, pageSize: 40, total: 0 });

async function load() {
  page.value = await api.get('/media', q);
}

async function upload(file: File) {
  try {
    const fd = new FormData();
    fd.append('file', file);
    await api.post('/media', fd);
    load();
  } catch (e) {
    showError(e);
  }
  return false;
}

const size = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
onMounted(load);
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Media') }}</h2>
      <div class="toolbar">
        <el-input v-model="q.q" :placeholder="t('Search file name')" clearable style="width: 220px" @keyup.enter="load" @clear="load" />
        <el-upload v-if="can('catalog.write')" :show-file-list="false" :before-upload="upload" multiple accept="image/*,application/pdf">
          <el-button type="primary">{{ t('Upload') }}</el-button>
        </el-upload>
      </div>
    </div>
    <el-card shadow="never">
      <div class="grid">
        <div v-for="m in page.data" :key="m.id" class="item">
          <img v-if="m.mimeType.startsWith('image/')" :src="m.url" :alt="m.alt ?? m.filename" />
          <div v-else class="file">{{ m.mimeType }}</div>
          <div class="ellipsis" :title="m.filename">{{ m.filename }}</div>
          <div class="muted">{{ size(m.sizeBytes) }} · {{ fmtDate(m.createdAt) }}</div>
        </div>
      </div>
      <el-empty v-if="!page.data.length" :description="t('No media yet')" />
      <div class="pager">
        <el-pagination v-model:current-page="q.page" :page-size="q.pageSize" :total="page.total" layout="total, prev, pager, next" @current-change="load" />
      </div>
    </el-card>
  </div>
</template>

<style scoped>
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 12px;
}
.item {
  border: 1px solid #e4e7ed;
  border-radius: 6px;
  padding: 8px;
  font-size: 13px;
}
.item img,
.file {
  width: 100%;
  height: 110px;
  object-fit: contain;
  background: #fafafa;
  display: flex;
  align-items: center;
  justify-content: center;
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
