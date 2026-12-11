<script setup lang="ts">
import { reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { t } from '../i18n';
import { session } from '../session';

const open = defineModel<boolean>({ required: true });
defineProps<{ forced?: boolean }>();

const form = reactive({ currentPassword: '', newPassword: '', confirm: '' });
const saving = ref(false);

async function submit() {
  if (form.newPassword !== form.confirm) {
    ElMessage.error(t('Passwords do not match'));
    return;
  }
  saving.value = true;
  try {
    await api.put('/auth/password', { currentPassword: form.currentPassword, newPassword: form.newPassword });
    if (session.me) session.me.mustChangePassword = false;
    ElMessage.success(t('Password changed'));
    Object.assign(form, { currentPassword: '', newPassword: '', confirm: '' });
    open.value = false;
  } catch (e) {
    showError(e);
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <el-dialog
    v-model="open"
    :title="t('Change password')"
    width="420px"
    :close-on-click-modal="!forced"
    :close-on-press-escape="!forced"
    :show-close="!forced"
  >
    <el-alert v-if="forced" type="warning" :closable="false" style="margin-bottom: 16px">
      {{ t('Please set a new password before continuing.') }}
    </el-alert>
    <el-form label-position="top" @submit.prevent="submit">
      <el-form-item :label="t('Current password')">
        <el-input v-model="form.currentPassword" type="password" show-password />
      </el-form-item>
      <el-form-item :label="t('New password')">
        <el-input v-model="form.newPassword" type="password" show-password />
        <div class="muted">{{ t('At least 10 characters with letters and digits; not your username or a common word such as "password".') }}</div>
      </el-form-item>
      <el-form-item :label="t('Confirm new password')">
        <el-input v-model="form.confirm" type="password" show-password />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button v-if="!forced" @click="open = false">{{ t('Cancel') }}</el-button>
      <el-button type="primary" :loading="saving" @click="submit">{{ t('Save') }}</el-button>
    </template>
  </el-dialog>
</template>
