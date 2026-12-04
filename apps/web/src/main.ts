import { createApp } from 'vue';
import ElementPlus from 'element-plus';
import 'element-plus/dist/index.css';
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

createApp(App).use(ElementPlus).use(router).mount('#app');
