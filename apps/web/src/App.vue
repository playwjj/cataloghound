<script setup lang="ts">
import { computed } from 'vue';
import en from 'element-plus/es/locale/lang/en';
import zhCn from 'element-plus/es/locale/lang/zh-cn';
import { locale } from './i18n';

const elLocale = computed(() => (locale.value === 'zh-CN' ? zhCn : en));
</script>

<template>
  <el-config-provider :locale="elLocale">
    <router-view />
  </el-config-provider>
</template>

<style>
html,
body,
#app {
  margin: 0;
  height: 100%;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  color: #1f2329;
  background: #f5f6f8;
}
.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
  gap: 12px;
  flex-wrap: wrap;
}
.page-header h2 {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
}
.toolbar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.muted {
  color: #8a919f;
  font-size: 12px;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.pager {
  margin-top: 16px;
  display: flex;
  justify-content: flex-end;
}
/* Phones (v3.2): one column, full-width dialogs, tables scroll sideways. */
@media (max-width: 768px) {
  .el-main {
    padding: 12px 10px !important;
  }
  .page-header h2 {
    font-size: 17px;
  }
  .el-dialog {
    width: 94vw !important;
    --el-dialog-margin-top: 4vh;
  }
  .el-drawer.rtl {
    width: 100vw !important;
  }
  .el-dialog .el-form-item {
    flex-wrap: wrap;
  }
  .el-dialog .el-form-item__label {
    width: 100% !important;
    justify-content: flex-start;
  }
  .el-dialog .el-form-item__content {
    margin-left: 0 !important;
  }
  .el-card__body {
    padding: 12px;
  }
  .el-table {
    font-size: 12px;
  }
  .toolbar > .el-input,
  .toolbar > .el-select {
    width: 100% !important;
  }
  .pager .el-pagination {
    flex-wrap: wrap;
  }
}
</style>
