<template>
  <aside class="script-panel">
    <div class="panel-head">
      <span class="panel-title"><RLucideIcon name="Code2" :size="16" /> {{ '回测方案' }}</span>
      <div class="panel-actions">
        <RButton size="small" plain :title="'方案文件夹'" @click="openDir">
          <RLucideIcon name="FolderOpen" :size="14" /> {{ '文件夹' }}
        </RButton>
        <RButton size="small" plain @click="$emit('create')">
          <RLucideIcon name="Plus" :size="14" /> {{ '新建' }}
        </RButton>
      </div>
    </div>

    <div class="script-list">
      <div v-if="scripts.length === 0" class="script-empty">
        <RLucideIcon name="FileCode2" :size="26" />
        <p>{{ scriptDir ? '还没有保存的方案' : '还没有配置方案文件夹' }}</p>
        <p class="sub">
          {{
            scriptDir
              ? '点「新建」写一段策略代码，或把 .md 放进文件夹后刷新'
              : '点上方「文件夹」填一个绝对路径，目录里每个 .md 就是一个回测方案'
          }}
        </p>
      </div>

      <div
        v-for="script in scripts"
        :key="script.id"
        class="script-item"
        :class="{ active: script.id === currentId }"
        @click="$emit('select', script.id as number)"
      >
        <div class="item-head">
          <span class="item-name">{{ script.name }}</span>
          <span v-if="script.source === 'ai'" class="ai-badge">AI</span>
        </div>
        <div class="item-foot">
          <div class="item-meta">
            <span>{{ script.lastRunAt ? `上次运行 ${formatTime(script.lastRunAt)}` : '尚未运行' }}</span>
            <span v-if="script.lastSummary">
              {{ `收益 ${formatPct(script.lastSummary.return_rate)} · 回撤 ${script.lastSummary.max_drawdown}%` }}
            </span>
          </div>
          <div class="item-actions" @click.stop>
            <RButton circle size="small" title="复制" @click="$emit('duplicate', script.id as number)">
              <RLucideIcon name="Copy" :size="12" />
            </RButton>
            <RButton
              v-if="confirmDeleteId !== script.id"
              circle
              size="small"
              type="danger"
              title="删除"
              @click="confirmDeleteId = script.id ?? null"
            >
              <RLucideIcon name="Trash2" :size="12" />
            </RButton>
            <template v-else>
              <RButton size="small" type="danger" @click="$emit('remove', script.id as number); confirmDeleteId = null">
                {{ '确认' }}
              </RButton>
              <RButton size="small" text @click="confirmDeleteId = null">{{ '取消' }}</RButton>
            </template>
          </div>
        </div>
      </div>
    </div>

    <RModal :visible="dirOpen" :title="'回测方案文件夹'" :width="560" @close="dirOpen = false">
      <div class="dir-body">
        <label>{{ '绝对路径' }}</label>
        <input v-model="dirInput" class="dir-input" placeholder="/home/you/notes/backtest-scripts" />
        <p class="dir-hint">
          {{ '一个 .md = 一个方案（代码在 ```js 块里）；目录里的文件可直接用编辑器改，也适合纳入 git。' }}
        </p>
        <p v-if="dirError" class="dir-error">{{ dirError }}</p>
      </div>
      <template #footer>
        <RButton size="small" @click="dirOpen = false">{{ '取消' }}</RButton>
        <RButton size="small" type="primary" @click="handleSaveDir">{{ '保存' }}</RButton>
      </template>
    </RModal>
  </aside>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { RButton, RModal, RLucideIcon } from '@ruinb0w/ui'
import type { StrategyScriptRecord } from '../../db/strategyScripts'

const props = defineProps<{ scripts: StrategyScriptRecord[]; currentId: number | null; scriptDir?: string }>()
const emit = defineEmits<{
  select: [id: number]
  create: []
  duplicate: [id: number]
  remove: [id: number]
  dirChange: [dir: string]
}>()

const confirmDeleteId = ref<number | null>(null)
const dirOpen = ref(false)
const dirInput = ref('')
const dirError = ref('')

function openDir() {
  dirError.value = ''
  dirInput.value = props.scriptDir ?? ''
  dirOpen.value = true
}

function handleSaveDir() {
  dirError.value = ''
  emit('dirChange', dirInput.value.trim())
  dirOpen.value = false
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function formatPct(value: number): string {
  return `${value >= 0 ? '+' : ''}${value}%`
}
</script>

<style scoped>
.script-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border: 1px solid var(--border-default);
  border-radius: 8px;
  overflow: hidden;
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-default);
  font-size: 13px;
  font-weight: 600;
}

.panel-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.panel-actions {
  display: flex;
  gap: 6px;
}

.dir-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
}

.dir-input {
  padding: 6px 8px;
  border: 1px solid var(--border-default);
  border-radius: 6px;
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 13px;
}

.dir-hint {
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.dir-error {
  color: var(--color-danger);
  font-size: 12px;
}

.script-list {
  flex: 1;
  overflow: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.script-empty {
  text-align: center;
  color: var(--text-secondary);
  padding: 24px 8px;
  font-size: 12px;
}

.script-empty .sub {
  opacity: 0.7;
}

.script-item {
  padding: 8px 10px;
  border: 1px solid var(--border-default);
  border-radius: 6px;
  cursor: pointer;
}

.script-item.active {
  border-color: var(--color-primary);
  background: rgba(22, 119, 255, 0.06);
}

.item-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.item-name {
  font-size: 13px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ai-badge {
  flex: 0 0 auto;
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(22, 119, 255, 0.15);
  color: var(--color-primary);
}

.item-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-secondary);
}

/* 时间与收益各占一行（共约 32px，比 28px 的按钮高），按钮作为兄弟在右侧居中，不再决定行高 */
.item-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  white-space: nowrap;
}

.item-meta span {
  overflow: hidden;
  text-overflow: ellipsis;
}

.item-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 4px;
}
</style>
