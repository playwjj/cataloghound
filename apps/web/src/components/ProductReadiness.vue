<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import { api } from '../api';
import { t } from '../i18n';
import { issueText, statusLabel, statusTag } from '../readiness';
import { can } from '../session';

/** Channel readiness of one product (v3.0): per connection, ready / warning / blocked with the reasons. */
const props = defineProps<{ productId: string; version: number }>();
const rows = ref<any[]>([]);

async function load() {
  try {
    rows.value = await api.get(`/products/${props.productId}/readiness`);
  } catch {
    rows.value = [];
  }
}
onMounted(load);
watch(() => props.version, load);
</script>

<template>
  <div v-if="rows.length" class="readiness">
    <span class="muted label">{{ t('Channel readiness') }}</span>
    <el-popover v-for="r in rows" :key="r.connectionId" placement="bottom-start" :width="360" trigger="hover" :disabled="!r.issues.length">
      <template #reference>
        <el-tag :type="statusTag(r.status)" effect="light" class="tag">
          {{ r.connectionName }} · {{ statusLabel(r.status) }}<span v-if="r.issues.length"> ({{ r.issues.length }})</span>
        </el-tag>
      </template>
      <div v-for="(i, k) in r.issues" :key="k" class="issue">
        <el-tag :type="i.severity === 'block' ? 'danger' : 'warning'" size="small" effect="plain">{{ i.severity === 'block' ? t('Blocks sync') : t('Warning') }}</el-tag>
        {{ issueText(i) }}
      </div>
      <router-link v-if="can('channels.manage')" :to="`/channels/${r.connectionId}?tab=readiness`" class="muted">{{ t('Readiness rules of this channel') }}</router-link>
    </el-popover>
  </div>
</template>

<style scoped>
.readiness {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 12px;
}
.label {
  margin-right: 4px;
}
.tag {
  cursor: default;
}
.issue {
  margin-bottom: 6px;
}
</style>
