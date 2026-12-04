<script setup lang="ts">
import { nextTick, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, errorText } from '../api';
import { t } from '../i18n';
import { loadSession } from '../session';

const route = useRoute();
const router = useRouter();
const form = reactive({ username: '', password: '' });
const error = ref('');
const loading = ref(false);
/** Second step: set when the account uses two-factor sign-in. */
const challenge = ref<string | null>(null);
const code = ref('');
const codeInput = ref<{ focus: () => void } | null>(null);

async function done() {
  await loadSession();
  const next = typeof route.query.next === 'string' && route.query.next.startsWith('/') ? route.query.next : '/';
  router.replace(next);
}

async function submit() {
  error.value = '';
  loading.value = true;
  try {
    const res = await api.post<{ twoFactorRequired?: boolean; challenge?: string }>('/auth/login', form);
    if (res.twoFactorRequired && res.challenge) {
      challenge.value = res.challenge;
      code.value = '';
      await nextTick();
      codeInput.value?.focus();
      return;
    }
    await done();
  } catch (e) {
    error.value = errorText(e);
  } finally {
    loading.value = false;
  }
}

async function submitCode() {
  error.value = '';
  loading.value = true;
  try {
    await api.post('/auth/login/second-factor', { challenge: challenge.value, code: code.value.trim() });
    await done();
  } catch (e: any) {
    error.value = errorText(e);
    // Timed out or too many wrong codes: back to the password.
    if (e?.code === 'challenge_expired') back();
  } finally {
    loading.value = false;
  }
}

function back() {
  challenge.value = null;
  code.value = '';
  form.password = '';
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
      <el-form v-if="!challenge" label-position="top" @submit.prevent="submit">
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
      <el-form v-else label-position="top" @submit.prevent="submitCode">
        <p class="step">
          {{ t('Enter the 6-digit code from your authenticator app.') }}
        </p>
        <el-form-item :label="t('Authentication code')">
          <el-input
            ref="codeInput"
            v-model="code"
            autocomplete="one-time-code"
            inputmode="numeric"
            maxlength="6"
            placeholder="123456"
            class="code"
          />
        </el-form-item>
        <el-alert v-if="error" type="error" :title="error" :closable="false" style="margin-bottom: 16px" />
        <el-button type="primary" native-type="submit" :loading="loading" :disabled="!code.trim()" style="width: 100%">
          {{ t('Verify') }}
        </el-button>
        <div class="links">
          <span class="muted">{{ t('Lost your phone? Ask an administrator to reset two-factor sign-in.') }}</span>
          <el-link :underline="false" @click="back">{{ t('Back') }}</el-link>
        </div>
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
.step {
  font-size: 13px;
  color: var(--el-text-color-regular);
  margin: 0 0 12px;
}
.code :deep(input) {
  font-size: 18px;
  letter-spacing: 3px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.links {
  display: flex;
  justify-content: space-between;
  margin-top: 12px;
  font-size: 13px;
}
</style>
