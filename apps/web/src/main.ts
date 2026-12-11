import { createApp } from 'vue';
// Components and their styles are imported on demand (see vite.config.ts). These
// are used as functions, not tags, so their styles are loaded here.
import 'element-plus/theme-chalk/base.css';
import 'element-plus/theme-chalk/el-message.css';
import 'element-plus/theme-chalk/el-message-box.css';
import 'element-plus/theme-chalk/el-notification.css';
import App from './App.vue';
import { setUnauthorizedHandler } from './api';
import { router } from './router';
import { session } from './session';

setUnauthorizedHandler(() => {
  session.me = null;
  if (router.currentRoute.value.path !== '/login') {
    router.push({ path: '/login', query: { next: router.currentRoute.value.fullPath } });
  }
});

createApp(App).use(router).mount('#app');
