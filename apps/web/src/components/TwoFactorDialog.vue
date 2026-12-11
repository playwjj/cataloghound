<script setup lang="ts">
/**
 * Two-factor sign-in for the signed-in user: set up an authenticator app
 * (QR code + confirmation code), or turn it off. A lost phone is reset by an
 * administrator (Users page) or the CLI.
 * With `forced` (required by the settings and not set up yet) it cannot be closed.
 */
import { computed, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import QRCode from 'qrcode';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { t } from '../i18n';
import { loadSession, logout } from '../session';

const props = defineProps<{ modelValue: boolean; forced?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [open: boolean] }>();
const open = computed({ get: () => props.modelValue, set: (v) => emit('update:modelValue', v) });

interface Status {
  policy: 'off' | 'optional' | 'required';
  enabled: boolean;
  enabledAt: string | null;
}
const status = ref<Status | null>(null);
/** Setup in progress: the secret to scan. */
const setup = ref<{ secret: string; qr: string } | null>(null);
const code = ref('');
const busy = ref(false);
const error = ref('');

async function load() {
  error.value = '';
  status.value = await api.get<Status>('/auth/two-factor');
}

watch(
  () => props.modelValue,
  (v) => {
    if (!v) return;
    setup.value = null;
    code.value = '';
    load().then(() => {
      if (props.forced && !status.value?.enabled) start();
    });
  },
  { immediate: true },
);

async function start() {
  busy.value = true;
  error.value = '';
  try {
    const r = await api.post<{ secret: string; otpauthUrl: string }>('/auth/two-factor/setup');
    setup.value = { secret: r.secret, qr: await QRCode.toDataURL(r.otpauthUrl, { margin: 1, width: 200 }) };
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

async function confirm() {
  busy.value = true;
  error.value = '';
  try {
    status.value = await api.post<Status>('/auth/two-factor/enable', { code: code.value.trim() });
    setup.value = null;
    ElMessage.success(t('Two-factor sign-in is on'));
    await loadSession();
    if (props.forced) open.value = false;
  } catch (e) {
    error.value = errorText(e);
  } finally {
    busy.value = false;
  }
}

async function askPassword(title: string): Promise<string | null> {
  try {
    const { value } = (await ElMessageBox.prompt(t('Enter your password to continue.'), title, {
      inputType: 'password',
      inputValidator: (v: string) => !!v || t('Required'),
    })) as { value: string };
    return value;
  } catch {
    return null;
  }
}

async function turnOff() {
  const password = await askPassword(t('Turn off two-factor sign-in'));
  if (!password) return;
  try {
    await api.del('/auth/two-factor', { password });
    ElMessage.success(t('Two-factor sign-in is off'));
    await load();
    await loadSession();
  } catch (e) {
    showError(e);
  }
}

function copyKey() {
  navigator.clipboard?.writeText(setup.value!.secret).then(
    () => ElMessage.success(t('Copied')),
    () => ElMessage.error(t('Copy failed; select the key and copy it by hand.')),
  );
}

async function signOut() {
  await logout();
  location.href = '/login';
}
</script>

<template>
  <el-dialog
    v-model="open"
    :title="t('Two-factor sign-in')"
    width="480px"
    :close-on-click-modal="!forced"
    :close-on-press-escape="!forced"
    :show-close="!forced"
    append-to-body
  >
    <!-- Setup -->
    <template v-if="setup">
      <el-alert v-if="forced" type="info" :closable="false" show-icon class="gap" :title="t('Your administrator requires two-factor sign-in.')" />
      <ol class="steps">
        <li>{{ t('Install an authenticator app, such as Google Authenticator, Microsoft Authenticator or 1Password.') }}</li>
        <li>
          {{ t('Scan this QR code with the app.') }}
          <div class="qr"><img :src="setup.qr" alt="QR code" width="200" height="200" /></div>
          <div class="muted small">{{ t('Cannot scan? Enter this key instead:') }}</div>
          <div class="secret-row">
            <code class="secret">{{ setup.secret }}</code>
            <el-button size="small" @click="copyKey">{{ t('Copy key') }}</el-button>
          </div>
          <div class="muted small">{{ t('Choose "time-based" if the app asks.') }}</div>
        </li>
        <li>
          {{ t('Enter the 6-digit code the app shows.') }}
          <el-form class="confirm" @submit.prevent="confirm">
            <el-input v-model="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456" class="code" />
            <el-button type="primary" native-type="submit" :loading="busy" :disabled="code.trim().length !== 6">{{ t('Turn on') }}</el-button>
          </el-form>
        </li>
      </ol>
      <el-alert v-if="error" type="error" :closable="false" :title="error" />
      <div v-if="forced" class="row">
        <span class="spacer" />
        <el-link :underline="false" @click="signOut">{{ t('Sign out') }}</el-link>
      </div>
    </template>

    <!-- Status -->
    <template v-else-if="status">
      <template v-if="status.enabled">
        <p>
          <el-tag type="success">{{ t('On') }}</el-tag>
          <span class="muted small" style="margin-left: 8px">{{ t('Since') }} {{ new Date(status.enabledAt!).toLocaleDateString() }}</span>
        </p>
        <p class="muted">{{ t('Signing in asks for a code from your authenticator app after your password.') }}</p>
        <p class="muted small">{{ t('Lost your phone? An administrator can reset it on the Users page.') }}</p>
        <div v-if="status.policy !== 'required'" class="row">
          <el-button type="danger" plain @click="turnOff">{{ t('Turn off') }}</el-button>
        </div>
        <p v-if="status.policy === 'off'" class="muted small">{{ t('Two-factor sign-in is turned off in the settings, so codes are not asked for at the moment.') }}</p>
      </template>
      <template v-else-if="status.policy === 'off'">
        <p class="muted">{{ t('Two-factor sign-in is turned off in the settings. An administrator can turn it on.') }}</p>
      </template>
      <template v-else>
        <p>{{ t('Protect your account with a code from an authenticator app on your phone, asked for after your password.') }}</p>
        <el-alert v-if="error" type="error" :closable="false" :title="error" class="gap" />
        <el-button type="primary" :loading="busy" @click="start">{{ t('Set up') }}</el-button>
      </template>
    </template>
  </el-dialog>
</template>

<style scoped>
.secret {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
}
.secret-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
}
.secret {
  display: inline-block;
  padding: 4px 8px;
  background: var(--el-fill-color-light);
  border-radius: 4px;
  user-select: all;
  word-break: break-all;
}
.row {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-top: 12px;
}
.spacer {
  flex: 1;
}
.steps {
  padding-left: 18px;
  line-height: 1.6;
}
.steps li {
  margin-bottom: 12px;
}
.qr {
  margin: 8px 0;
}
.qr img {
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 4px;
}
.confirm {
  display: flex;
  gap: 8px;
  margin-top: 6px;
  max-width: 260px;
}
.code :deep(input) {
  letter-spacing: 3px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.gap {
  margin-bottom: 12px;
}
.small {
  font-size: 12px;
}
</style>
