<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { api, errorText } from '../api';
import { buildTree, loadCategories, type Category, type CategoryNode } from '../categories';
import { t } from '../i18n';
import { can } from '../session';

const all = ref<Category[]>([]);
const tree = computed<CategoryNode[]>(() => buildTree(all.value));
const showArchived = ref(false);
const current = ref<Category | null>(null);
const edit = reactive({ name: '', parentId: '' as string | null, position: 0 });
const attributes = ref<any[]>([]);
const bindings = ref<Array<{ attributeId: string; required: boolean; weight: number }>>([]);
const inherited = ref<any[]>([]);
const createOpen = ref(false);
const createForm = reactive({ code: '', name: '', parentId: '' as string | null });
const structure = computed(() => can('catalog.structure'));

async function reload() {
  all.value = await loadCategories(showArchived.value);
  if (current.value) {
    const fresh = all.value.find((c) => c.id === current.value!.id);
    if (fresh) select(fresh);
  }
}

async function select(c: Category) {
  current.value = c;
  Object.assign(edit, { name: c.name, parentId: c.parentId, position: c.position });
  const [own, tpl] = await Promise.all([
    api.get(`/categories/${c.id}/attributes`),
    api.get(`/categories/${c.id}/template`),
  ]);
  bindings.value = own;
  inherited.value = tpl.filter((e: any) => e.inheritedFrom);
}

const attrName = (id: string) => attributes.value.find((a) => a.id === id)?.name ?? id;
const catName = (id: string) => all.value.find((c) => c.id === id)?.name ?? id;
const unbound = computed(() => attributes.value.filter((a) => !bindings.value.some((b) => b.attributeId === a.id)));
const addAttrId = ref('');

function addBinding() {
  if (!addAttrId.value) return;
  bindings.value.push({ attributeId: addAttrId.value, required: false, weight: 1 });
  addAttrId.value = '';
}

async function saveCategory() {
  if (!current.value) return;
  try {
    await api.patch(`/categories/${current.value.id}`, {
      name: edit.name,
      parentId: edit.parentId || null,
      position: edit.position,
    });
    ElMessage.success(t('Saved'));
    reload();
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

async function saveTemplate() {
  if (!current.value) return;
  try {
    await api.put(`/categories/${current.value.id}/attributes`, {
      attributes: bindings.value.map((b, i) => ({ ...b, position: i })),
    });
    ElMessage.success(t('Template saved; product completeness recalculated'));
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

async function setArchived(archived: boolean) {
  if (!current.value) return;
  try {
    await api.post(`/categories/${current.value.id}/${archived ? 'archive' : 'restore'}`);
    reload();
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

async function create() {
  try {
    const c = await api.post('/categories', { ...createForm, parentId: createForm.parentId || null });
    createOpen.value = false;
    Object.assign(createForm, { code: '', name: '', parentId: '' });
    await reload();
    select(c);
  } catch (e) {
    ElMessage.error(errorText(e));
  }
}

function openCreate(parentId?: string) {
  createForm.parentId = parentId ?? '';
  createOpen.value = true;
}

onMounted(async () => {
  attributes.value = await api.getAll('/attributes');
  reload();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>{{ t('Categories') }}</h2>
      <div class="toolbar">
        <el-checkbox v-model="showArchived" @change="reload">{{ t('Show archived') }}</el-checkbox>
        <el-button v-if="structure" type="primary" @click="openCreate()">{{ t('New category') }}</el-button>
      </div>
    </div>
    <el-row :gutter="16">
      <el-col :span="8">
        <el-card shadow="never">
          <el-tree
            :data="tree"
            node-key="id"
            :props="{ label: 'name', children: 'children' }"
            default-expand-all
            highlight-current
            :expand-on-click-node="false"
            @node-click="select"
          >
            <template #default="{ data }">
              <span :style="{ color: data.archivedAt ? '#aaa' : undefined }">
                {{ data.name }} <span class="muted mono">{{ data.code }}</span>
                <span class="muted"> · {{ data.productCount }}</span>
              </span>
            </template>
          </el-tree>
          <el-empty v-if="!tree.length" :description="t('No categories yet')" />
        </el-card>
      </el-col>
      <el-col :span="16">
        <el-card v-if="current" shadow="never">
          <template #header>
            <div class="page-header" style="margin: 0">
              <b>{{ current.name }} <span class="muted mono">{{ current.code }}</span></b>
              <div v-if="structure" class="toolbar">
                <el-button size="small" @click="openCreate(current.id)">+ {{ t('Sub-category') }}</el-button>
                <el-button v-if="!current.archivedAt" size="small" @click="setArchived(true)">{{ t('Archive') }}</el-button>
                <el-button v-else size="small" @click="setArchived(false)">{{ t('Restore') }}</el-button>
              </div>
            </div>
          </template>
          <el-form label-width="100px" :disabled="!structure" style="max-width: 520px">
            <el-form-item :label="t('Name')"><el-input v-model="edit.name" /></el-form-item>
            <el-form-item :label="t('Parent')">
              <el-tree-select
                v-model="edit.parentId"
                :data="tree"
                :props="{ label: 'name', children: 'children' }"
                node-key="id"
                check-strictly
                clearable
                :placeholder="t('(root)')"
                style="width: 100%"
              />
            </el-form-item>
            <el-form-item :label="t('Position')"><el-input-number v-model="edit.position" /></el-form-item>
            <el-form-item v-if="structure"><el-button type="primary" @click="saveCategory">{{ t('Save') }}</el-button></el-form-item>
          </el-form>

          <h4>{{ t('Attribute template') }}</h4>
          <p class="muted">{{ t('Sub-categories inherit these attributes. Required attributes must be filled before publishing.') }}</p>
          <el-table v-if="inherited.length" :data="inherited" size="small" style="margin-bottom: 12px">
            <el-table-column :label="t('Inherited attribute')"><template #default="{ row }">{{ row.attribute.name }} <span class="muted mono">{{ row.attribute.code }}</span></template></el-table-column>
            <el-table-column :label="t('From')"><template #default="{ row }">{{ catName(row.inheritedFrom) }}</template></el-table-column>
            <el-table-column :label="t('Required')" width="90"><template #default="{ row }">{{ row.required ? '✓' : '' }}</template></el-table-column>
            <el-table-column :label="t('Weight')" prop="weight" width="80" />
          </el-table>
          <el-table :data="bindings" size="small">
            <el-table-column :label="t('Attribute')"><template #default="{ row }">{{ attrName(row.attributeId) }}</template></el-table-column>
            <el-table-column :label="t('Required')" width="100">
              <template #default="{ row }"><el-switch v-model="row.required" :disabled="!structure" /></template>
            </el-table-column>
            <el-table-column :label="t('Weight')" width="150">
              <template #default="{ row }"><el-input-number v-model="row.weight" :min="0" :max="100" size="small" :disabled="!structure" /></template>
            </el-table-column>
            <el-table-column v-if="structure" width="80">
              <template #default="{ $index }"><el-button link type="danger" @click="bindings.splice($index, 1)">{{ t('Remove') }}</el-button></template>
            </el-table-column>
          </el-table>
          <div v-if="structure" class="toolbar" style="margin-top: 12px">
            <el-select v-model="addAttrId" filterable :placeholder="t('Add attribute')" style="width: 240px">
              <el-option v-for="a in unbound" :key="a.id" :label="`${a.name} (${a.code})`" :value="a.id" />
            </el-select>
            <el-button @click="addBinding">{{ t('Add') }}</el-button>
            <el-button type="primary" @click="saveTemplate">{{ t('Save template') }}</el-button>
          </div>
        </el-card>
        <el-empty v-else :description="t('Select a category')" />
      </el-col>
    </el-row>

    <el-dialog v-model="createOpen" :title="t('New category')" width="440px">
      <el-form label-position="top">
        <el-form-item :label="t('Code')" required><el-input v-model="createForm.code" /></el-form-item>
        <el-form-item :label="t('Name')" required><el-input v-model="createForm.name" /></el-form-item>
        <el-form-item :label="t('Parent')">
          <el-tree-select
            v-model="createForm.parentId"
            :data="tree"
            :props="{ label: 'name', children: 'children' }"
            node-key="id"
            check-strictly
            clearable
            :placeholder="t('(root)')"
            style="width: 100%"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createOpen = false">{{ t('Cancel') }}</el-button>
        <el-button type="primary" @click="create">{{ t('Create') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>
