<script setup lang="ts">
/**
 * Product description editor: a visual editor (TipTap) with an HTML view.
 * The visual editor keeps only what it understands (headings, paragraphs,
 * lists, quotes, links, basic marks). Descriptions using anything else
 * (tables, images, inline styles from an import) open in the HTML view so
 * nothing is dropped by simply opening the product.
 */
import { onBeforeUnmount, ref, watch } from 'vue';
import { ElMessageBox } from 'element-plus';
import { EditorContent, useEditor } from '@tiptap/vue-3';
import StarterKit from '@tiptap/starter-kit';
import { t } from '../i18n';

const props = defineProps<{ modelValue: string; disabled?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();

const mode = ref<'visual' | 'html'>('visual');
const lossy = ref(false);
/** What this component last emitted, to tell our own updates from outside changes. */
let lastEmitted: string | null = null;
function emitValue(v: string) {
  lastEmitted = v;
  emit('update:modelValue', v);
}

const editor = useEditor({
  extensions: [
    StarterKit.configure({
      heading: { levels: [2, 3, 4] },
      codeBlock: false,
      link: { openOnClick: false, autolink: true, HTMLAttributes: { target: null, rel: null } },
    }),
  ],
  content: '',
  editable: !props.disabled,
  onUpdate: ({ editor: e }) => {
    if (mode.value !== 'visual') return;
    emitValue(e.isEmpty ? '' : e.getHTML());
  },
});

/** Markup compared without formatting whitespace or attribute order. */
function canonical(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const walk = (n: Node): string => {
    if (n.nodeType === Node.TEXT_NODE) return (n.textContent ?? '').replace(/\s+/g, ' ');
    if (n.nodeType !== Node.ELEMENT_NODE) return '';
    const el = n as Element;
    const attrs = [...el.attributes].map((a) => `${a.name}=${a.value}`).sort().join(' ');
    return `<${el.tagName.toLowerCase()} ${attrs}>${[...el.childNodes].map(walk).join('')}</${el.tagName.toLowerCase()}>`;
  };
  return [...doc.body.childNodes].map(walk).join('').replace(/> +</g, '><').trim();
}

/** Would loading this HTML into the visual editor change it? Plain text is fine: it only gains paragraphs. */
function keptByEditor(html: string): boolean {
  if (!editor.value || !html.trim() || !/<[a-z]/i.test(html)) return true;
  editor.value.commands.setContent(html, { emitUpdate: false });
  return canonical(editor.value.getHTML()) === canonical(html);
}

function load(html: string) {
  lossy.value = !keptByEditor(html);
  if (lossy.value) mode.value = 'html';
  else editor.value?.commands.setContent(html || '', { emitUpdate: false });
}

// Content arrives after the product loads; reload only when it changes from
// outside. Our own (possibly already outdated) emits must not reset the editor,
// or fast typing would be undone.
watch(
  () => [props.modelValue, editor.value] as const,
  ([html, e]) => {
    if (!e || mode.value === 'html' || html === lastEmitted) return;
    if (html === (e.isEmpty ? '' : e.getHTML())) return;
    load(html);
  },
  { immediate: true },
);
watch(
  () => props.disabled,
  (d) => editor.value?.setEditable(!d),
);

async function setMode(next: 'visual' | 'html') {
  if (next === mode.value) return;
  if (next === 'visual') {
    if (!keptByEditor(props.modelValue)) {
      try {
        await ElMessageBox.confirm(
          t('This description uses HTML the visual editor cannot keep (for example tables, images or styles). Switching removes it. Continue?'),
          t('Switch to visual editor'),
          { type: 'warning' },
        );
      } catch {
        return;
      }
    }
    editor.value?.commands.setContent(props.modelValue || '', { emitUpdate: false });
    mode.value = 'visual';
    lossy.value = false;
    const e = editor.value;
    if (e) emitValue(e.isEmpty ? '' : e.getHTML());
  } else {
    mode.value = 'html';
  }
}

async function setLink() {
  const e = editor.value;
  if (!e) return;
  const current = (e.getAttributes('link').href as string | undefined) ?? '';
  let url: string;
  try {
    ({ value: url } = (await ElMessageBox.prompt(t('Link address (empty removes the link)'), t('Link'), {
      inputValue: current,
      inputPattern: /^$|^(https?:\/\/|mailto:)\S+$/i,
      inputErrorMessage: t('Use an address starting with https://, http:// or mailto:'),
    })) as { value: string });
  } catch {
    return;
  }
  const chain = e.chain().focus().extendMarkRange('link');
  if (url.trim()) chain.setLink({ href: url.trim() }).run();
  else chain.unsetLink().run();
}

type Tool = { key: string; label: string; title: string; run: () => void; active?: () => boolean; class?: string };
const tools: Tool[][] = [
  [
    { key: 'h2', label: 'H2', title: 'Heading', run: () => editor.value?.chain().focus().toggleHeading({ level: 2 }).run(), active: () => !!editor.value?.isActive('heading', { level: 2 }) },
    { key: 'h3', label: 'H3', title: 'Subheading', run: () => editor.value?.chain().focus().toggleHeading({ level: 3 }).run(), active: () => !!editor.value?.isActive('heading', { level: 3 }) },
  ],
  [
    { key: 'b', label: 'B', title: 'Bold', class: 'b', run: () => editor.value?.chain().focus().toggleBold().run(), active: () => !!editor.value?.isActive('bold') },
    { key: 'i', label: 'I', title: 'Italic', class: 'i', run: () => editor.value?.chain().focus().toggleItalic().run(), active: () => !!editor.value?.isActive('italic') },
    { key: 'u', label: 'U', title: 'Underline', class: 'u', run: () => editor.value?.chain().focus().toggleUnderline().run(), active: () => !!editor.value?.isActive('underline') },
    { key: 's', label: 'S', title: 'Strikethrough', class: 's', run: () => editor.value?.chain().focus().toggleStrike().run(), active: () => !!editor.value?.isActive('strike') },
  ],
  [
    { key: 'ul', label: '•', title: 'Bulleted list', run: () => editor.value?.chain().focus().toggleBulletList().run(), active: () => !!editor.value?.isActive('bulletList') },
    { key: 'ol', label: '1.', title: 'Numbered list', run: () => editor.value?.chain().focus().toggleOrderedList().run(), active: () => !!editor.value?.isActive('orderedList') },
    { key: 'q', label: '❝', title: 'Quote', run: () => editor.value?.chain().focus().toggleBlockquote().run(), active: () => !!editor.value?.isActive('blockquote') },
    { key: 'hr', label: '―', title: 'Divider', run: () => editor.value?.chain().focus().setHorizontalRule().run() },
    { key: 'a', label: '🔗', title: 'Link', run: setLink, active: () => !!editor.value?.isActive('link') },
  ],
  [
    { key: 'undo', label: '↶', title: 'Undo', run: () => editor.value?.chain().focus().undo().run() },
    { key: 'redo', label: '↷', title: 'Redo', run: () => editor.value?.chain().focus().redo().run() },
  ],
];

onBeforeUnmount(() => editor.value?.destroy());
</script>

<template>
  <div class="rte" :class="{ disabled }">
    <div class="bar">
      <template v-if="mode === 'visual' && !disabled">
        <el-button-group v-for="(group, gi) in tools" :key="gi" class="group">
          <el-button
            v-for="tool in group"
            :key="tool.key"
            size="small"
            :class="[tool.class, { on: tool.active?.() }]"
            :title="t(tool.title)"
            :aria-label="t(tool.title)"
            :aria-pressed="tool.active ? !!tool.active() : undefined"
            @mousedown.prevent
            @click="tool.run"
          >
            {{ tool.label }}
          </el-button>
        </el-button-group>
      </template>
      <span class="spacer" />
      <el-radio-group :model-value="mode" size="small" @update:model-value="(v: any) => setMode(v)">
        <el-radio-button value="visual">{{ t('Visual') }}</el-radio-button>
        <el-radio-button value="html">HTML</el-radio-button>
      </el-radio-group>
    </div>
    <el-alert
      v-if="lossy && mode === 'html'"
      type="info"
      :closable="false"
      show-icon
      class="note"
      :title="t('This description uses HTML the visual editor cannot keep, so it opens as HTML.')"
    />
    <EditorContent v-show="mode === 'visual'" :editor="editor" class="content" />
    <el-input
      v-if="mode === 'html'"
      :model-value="modelValue"
      type="textarea"
      :rows="10"
      class="source"
      :disabled="disabled"
      @update:model-value="(v: string) => emitValue(v)"
    />
  </div>
</template>

<style scoped>
.rte {
  width: 100%;
  border: 1px solid var(--el-border-color);
  border-radius: 4px;
}
.bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  padding: 6px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  background: var(--el-fill-color-lighter);
}
.spacer {
  flex: 1;
}
.group .el-button {
  min-width: 30px;
  padding: 5px 8px;
}
.group .on {
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
}
.b {
  font-weight: 700;
}
.i {
  font-style: italic;
}
.u {
  text-decoration: underline;
}
.s {
  text-decoration: line-through;
}
.note {
  margin: 6px;
  width: auto;
}
.content :deep(.ProseMirror) {
  min-height: 160px;
  max-height: 480px;
  overflow-y: auto;
  padding: 8px 12px;
  outline: none;
  line-height: 1.6;
}
.content :deep(.ProseMirror p) {
  margin: 0 0 8px;
}
.content :deep(.ProseMirror blockquote) {
  border-left: 3px solid var(--el-border-color);
  margin: 0 0 8px;
  padding-left: 12px;
  color: var(--el-text-color-secondary);
}
.content :deep(.ProseMirror a) {
  color: var(--el-color-primary);
}
.source :deep(textarea) {
  border: none;
  box-shadow: none;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}
.disabled .content :deep(.ProseMirror) {
  background: var(--el-disabled-bg-color);
}
</style>
