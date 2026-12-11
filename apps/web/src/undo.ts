import { h } from 'vue';
import { ElButton, ElNotification } from 'element-plus';
import { showError } from './errors';
import { t } from './i18n';

/**
 * Danger tiers (v3.2): a change that can be taken back happens at once and
 * offers Undo for a few seconds, instead of asking first. Only what cannot be
 * undone still asks for confirmation.
 */
export function undoToast(message: string, undo: () => Promise<unknown>, done?: () => void) {
  let used = false;
  const n = ElNotification({
    type: 'success',
    title: message,
    duration: 8000,
    position: 'bottom-right',
    message: h(
      ElButton,
      {
        size: 'small',
        type: 'primary',
        plain: true,
        onClick: async () => {
          if (used) return;
          used = true;
          n.close();
          try {
            await undo();
            ElNotification({ type: 'info', title: t('Undone'), duration: 2500, position: 'bottom-right' });
            done?.();
          } catch (e) {
            showError(e);
          }
        },
      },
      () => t('Undo'),
    ),
  });
  return n;
}
