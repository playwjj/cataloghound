<script setup lang="ts">
/** The signed-in user's sessions (browsers and devices), with sign-out for the others. */
import { computed, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText } from '../api';
import { t } from '../i18n';

const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [open: boolean] }>();
const open = computed({ get: () => props.modelValue, set: (v) => emit('update:modelValue', v) });

interface Session {
  id: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}
const rows = ref<Session[]>([]);
const loading = ref(false);

async function load() {
  loading.value = true;
  try {
    rows.value = await api.get<Session[]>('/auth/sessions');
  } catch (e) {
    ElMessage.error(errorText(e));
  } finally {
    loading.value = false;
  }
}
watch(
  () => props.modelValue,
  (v) => v && load(),
  { immediate: true },
);

/** "Chrome on macOS" from a user agent, enough to recognise a device. */
function device(ua: string | null): string {
  if (!ua) return t('Unknown device');
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : /curl|node|python|axios|Go-http/i.test(ua)
              ? t('Script')
              : t('Browser');
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X|Macintosh/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? t('{browser} on {os}', { browser, os }) : browser;
}

const others = computed(() => rows.value.filter((r) => !r.current).length);

async function signOut(row: Session) {
  try {
    await api.del(`/auth/sessions/${row.id}`);
    ElMessage.success(t('Signed out'));
  } catch (e) {
    ElMessage.error(errorText(e));
  }
  await load();
}

async function signOutOthers() {
  try {
    await ElMessageBox.confirm(t('Sign out every other browser and device? You stay signed in here.'), t('Sign out other sessions'), {
      type: 'warning',
    });
  } catch {
    return;
  }
  try {
    await api.del('/auth/sessions');
    ElMessage.success(t('Signed out'));
  } catch (e) {
    ElMessage.error(errorText(e));
  }
  await load();
}
</script>

<template>
  <el-dialog v-model="open" :title="t('Signed-in devices')" width="640px" append-to-body>
    <p class="muted">{{ t('Where your account is signed in. Sign out anything you do not recognise, then change your password.') }}</p>
    <el-table v-loading="loading" :data="rows" size="small">
      <el-table-column :label="t('Device')" min-width="180">
        <template #default="{ row }">
          <span :title="row.userAgent ?? ''">{{ device(row.userAgent) }}</span>
          <el-tag v-if="row.current" size="small" type="success" style="margin-left: 6px">{{ t('This device') }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('IP address')" prop="ip" min-width="120" />
      <el-table-column :label="t('Last active')" min-width="150">
        <template #default="{ row }">{{ new Date(row.lastSeenAt).toLocaleString() }}</template>
      </el-table-column>
      <el-table-column :label="t('Signed in')" min-width="150">
        <template #default="{ row }">{{ new Date(row.createdAt).toLocaleString() }}</template>
      </el-table-column>
      <el-table-column width="90" align="right">
        <template #default="{ row }">
          <el-button v-if="!row.current" link type="danger" @click="signOut(row)">{{ t('Sign out') }}</el-button>
        </template>
      </el-table-column>
    </el-table>
    <template #footer>
      <el-button :disabled="others === 0" type="danger" plain @click="signOutOthers">{{ t('Sign out other sessions') }}</el-button>
      <el-button @click="open = false">{{ t('Close') }}</el-button>
    </template>
  </el-dialog>
</template>
