import { reactive, watch } from 'vue';

/**
 * List preferences remembered in this browser (v3.1): hidden columns,
 * column widths and row density, per list.
 */
export interface TablePrefs {
  hidden: string[];
  widths: Record<string, number>;
  density: 'small' | 'default' | 'large';
}

export function useTablePrefs(list: string, defaults: Partial<TablePrefs> = {}) {
  const key = `ch.table.${list}`;
  let saved: Partial<TablePrefs> = {};
  try {
    saved = JSON.parse(localStorage.getItem(key) ?? '{}');
  } catch {
    saved = {};
  }
  const prefs = reactive<TablePrefs>({
    hidden: saved.hidden ?? defaults.hidden ?? [],
    widths: saved.widths ?? {},
    density: saved.density ?? defaults.density ?? 'default',
  });
  watch(prefs, () => localStorage.setItem(key, JSON.stringify(prefs)), { deep: true });

  return {
    prefs,
    shown: (col: string) => !prefs.hidden.includes(col),
    toggle(col: string, on: boolean) {
      prefs.hidden = on ? prefs.hidden.filter((c) => c !== col) : [...new Set([...prefs.hidden, col])];
    },
    width: (col: string, fallback: number) => prefs.widths[col] ?? fallback,
    /** el-table @header-dragend handler: remembers the new width of a column with a column-key. */
    onResize(newWidth: number, _old: number, column: { columnKey?: string }) {
      if (column.columnKey) prefs.widths[column.columnKey] = Math.round(newWidth);
    },
    reset() {
      prefs.hidden = defaults.hidden ?? [];
      prefs.widths = {};
      prefs.density = defaults.density ?? 'default';
    },
  };
}

/** Whether a key press belongs to a text field (lists then ignore their own shortcuts). */
export function typingIn(e: KeyboardEvent) {
  const el = e.target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || !!el.closest('.el-select, .el-dialog, .el-drawer, .el-popper');
}
