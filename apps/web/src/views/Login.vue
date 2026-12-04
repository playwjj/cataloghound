<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, errorText } from '../api';
import { t } from '../i18n';
import { loadSession } from '../session';

const route = useRoute();
const router = useRouter();
const form = reactive({ username: '', password: '' });
const error = ref('');
const loading = ref(false);

async function submit() {
  error.value = '';
  loading.value = true;
  try {
    await api.post('/auth/login', form);
    await loadSession();
    const next = typeof route.query.next === 'string' && route.query.next.startsWith('/') ? route.query.next : '/';
    router.replace(next);
  } catch (e) {
    error.value = errorText(e);
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="wrap">
    <el-card class="card" shadow="never">
      <div class="brand">
        <img src="/logo.png" alt="CatalogHound" class="logo" />
        <h1>CatalogHound</h1>
        <p class="muted">{{ t('One standard product library for the whole company') }}</p>
      </div>
      <el-form label-position="top" @submit.prevent="submit">
        <el-form-item :label="t('Username')">
          <el-input v-model="form.username" autocomplete="username" autofocus />
        </el-form-item>
        <el-form-item :label="t('Password')">
          <el-input v-model="form.password" type="password" autocomplete="current-password" show-password />
        </el-form-item>
        <el-alert v-if="error" type="error" :title="error" :closable="false" style="margin-bottom: 16px" />
        <el-button type="primary" native-type="submit" :loading="loading" style="width: 100%">
          {{ t('Sign in') }}
        </el-button>
      </el-form>
    </el-card>
  </div>
</template>

<style scoped>
.wrap {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}
.card {
  width: 360px;
}
.brand {
  text-align: center;
  margin-bottom: 8px;
}
.logo {
  display: block;
  margin: 0 auto 14px;
  width: 56px;
  height: 56px;
  border-radius: 12px;
}
h1 {
  margin: 0 0 4px;
  font-size: 22px;
}
</style>
