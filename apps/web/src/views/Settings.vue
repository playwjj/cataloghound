<script setup lang="ts">
import { onMounted, reactive } from 'vue';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { display } from '../format';
import { t } from '../i18n';
import { can } from '../session';

const form = reactive({ timezone: 'UTC', defaultCurrency: 'USD', completenessThreshold: 80 });
const zones = (Intl as any).supportedValuesOf?.('timeZone') ?? ['UTC'];

async function save() {
  try {
    Object.assign(form, await api.put('/settings', form));
    display.timezone = form.timezone;
    ElMessage.success(t('Saved'));
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

onMounted(async () => Object.assign(form, await api.get('/settings')));
</script>

<template>
  <div>
    <div class="page-header"><h2>{{ t('Settings') }}</h2></div>
    <el-card shadow="never">
      <el-form label-width="200px" :disabled="!can('settings.manage')" style="max-width: 600px">
        <el-form-item :label="t('Display time zone')">
          <el-select v-model="form.timezone" filterable style="width: 100%">
            <el-option v-for="z in zones" :key="z" :label="z" :value="z" />
          </el-select>
          <div class="muted">{{ t('Times are stored in UTC and displayed in this zone.') }}</div>
        </el-form-item>
        <el-form-item :label="t('Default currency')"><el-input v-model="form.defaultCurrency" maxlength="3" style="width: 100px" /></el-form-item>
        <el-form-item :label="t('Completeness threshold')">
          <el-input-number v-model="form.completenessThreshold" :min="0" :max="100" /> <span class="muted">&nbsp;%</span>
        </el-form-item>
        <el-form-item v-if="can('settings.manage')"><el-button type="primary" @click="save">{{ t('Save') }}</el-button></el-form-item>
      </el-form>
    </el-card>
  </div>
</template>
