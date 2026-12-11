<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { api, errorText } from '../api';
import { showError } from '../errors';
import { display } from '../format';
import { t } from '../i18n';
import { can, loadSession, session } from '../session';
import { COMMON_LOCALES, localeName } from '../locales';

const form = reactive({
  timezone: 'UTC',
  defaultCurrency: 'USD',
  completenessThreshold: 80,
  twoFactor: 'off' as 'off' | 'optional' | 'required',
  defaultLocale: 'en',
  contentLocales: [] as string[],
});
const zones = (Intl as any).supportedValuesOf?.('timeZone') ?? ['UTC'];
/** The settings response only carries the two-factor policy for settings managers. */
const twoFactorKnown = ref(false);

async function save() {
  if (form.twoFactor === 'required' && session.me?.twoFactor?.policy !== 'required' && !session.me?.twoFactor?.enabled) {
    try {
      await ElMessageBox.confirm(
        t('Everyone, including you, must set up an authenticator app at their next request. You will be asked to do it right after saving. Continue?'),
        t('Require two-factor sign-in'),
        { type: 'warning' },
      );
    } catch {
      return;
    }
  }
  try {
    Object.assign(form, await api.put('/settings', form));
    display.timezone = form.timezone;
    display.defaultLocale = form.defaultLocale;
    display.contentLocales = [...form.contentLocales];
    // The policy changes what the console asks of this user (setup dialog, menu item).
    await loadSession();
    ElMessage.success(t('Saved'));
  } catch (e) {
    showError(e);
  }
}

onMounted(async () => {
  const s = await api.get('/settings');
  twoFactorKnown.value = 'twoFactor' in s;
  Object.assign(form, s);
});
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
        <el-divider content-position="left">{{ t('Content languages') }}</el-divider>
        <el-form-item :label="t('Main content language')">
          <el-select v-model="form.defaultLocale" filterable allow-create default-first-option style="width: 240px">
            <el-option v-for="l in COMMON_LOCALES" :key="l" :label="localeName(l)" :value="l" />
          </el-select>
          <div class="muted help">{{ t('The language product names and descriptions are written in. Use the language of your stores’ main market.') }}</div>
        </el-form-item>
        <el-form-item :label="t('Translated into')">
          <el-select v-model="form.contentLocales" multiple filterable allow-create default-first-option :placeholder="t('Single language')" style="width: 100%">
            <el-option v-for="l in COMMON_LOCALES.filter((x) => x !== form.defaultLocale)" :key="l" :label="localeName(l)" :value="l" />
          </el-select>
          <div class="muted help">
            {{ t('Each product gets a translation of its name, description and SEO fields for these languages; empty fields fall back to the main language. Shopify receives them for the languages the store has; the built-in WooCommerce channel does not take translations. Removing a language hides its translations but keeps them.') }}
          </div>
        </el-form-item>
        <el-divider content-position="left">{{ t('Security') }}</el-divider>
        <el-form-item v-if="twoFactorKnown" :label="t('Two-factor sign-in')">
          <div>
            <el-radio-group v-model="form.twoFactor">
              <el-radio-button value="off">{{ t('Off') }}</el-radio-button>
              <el-radio-button value="optional">{{ t('Optional') }}</el-radio-button>
              <el-radio-button value="required">{{ t('Required for everyone') }}</el-radio-button>
            </el-radio-group>
            <div class="muted help">
              <template v-if="form.twoFactor === 'off'">{{ t('Sign-in uses passwords only. Authenticators users already set up are kept for when it is turned on again.') }}</template>
              <template v-else-if="form.twoFactor === 'optional'">{{ t('Each user can turn on a code from an authenticator app (user menu, top right).') }}</template>
              <template v-else>{{ t('Every user must set up an authenticator app; until then they can do nothing else. API tokens are not affected.') }}</template>
            </div>
          </div>
        </el-form-item>
        <el-form-item v-else :label="t('Two-factor sign-in')"><span class="muted">{{ t('Managed by an administrator.') }}</span></el-form-item>
        <el-form-item v-if="can('settings.manage')"><el-button type="primary" @click="save">{{ t('Save') }}</el-button></el-form-item>
      </el-form>
    </el-card>
  </div>
</template>

<style scoped>
.help {
  font-size: 12px;
  line-height: 1.5;
  margin-top: 4px;
  max-width: 520px;
}
</style>
