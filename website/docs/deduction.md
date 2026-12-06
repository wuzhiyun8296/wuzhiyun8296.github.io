<script setup>
import { ref, computed, onMounted } from 'vue'

const API = (typeof location !== 'undefined' && ['localhost', '127.0.0.1'].includes(location.hostname))
  ? 'http://localhost:3001/api'
  : ((typeof location !== 'undefined' ? location.origin : '') + '/api')

const TIERS = [
  { id: 'surface', name: '表象', icon: '👁️' },
  { id: 'clue', name: '线索', icon: '🔎' },
  { id: 'redherring', name: '误导', icon: '🎭' },
  { id: 'truth', name: '真相', icon: '💡' },
  { id: 'core', name: '内核', icon: '🔥' }
]

const ROLES = { hero: '主角', ally: '同伴', rival: '对手', culprit: '幕后', other: '其他人' }

const cases = ref([])
const currentId = ref('')
const FTABS = [
  { id: 'truth', icon: '🧩', name: '真相板' },
  { id: 'links', icon: '⛓️', name: '推理链' },
  { id: 'chars', icon: '👥', name: '谁在查' },
  { id: 'events', icon: '⚡', name: '干扰' }
]
const ftab = ref((() => {
  const m = typeof location !== 'undefined' ? /[?&]tab=([a-z]+)/.exec(location.search || '') : null
  return m && ['truth', 'links', 'chars', 'events'].includes(m[1]) ? m[1] : 'truth'
})())
const reveal = ref(typeof location !== 'undefined' && /[?&]reveal=1/.test(location.search))
const loading = ref(true)

const cur = computed(() => cases.value.find(c => c.id === currentId.value) || cases.value[0] || null)
const nodes = computed(() => (cur.value && cur.value.nodes) || [])
const nodesOf = (tier) => nodes.value.filter(n => n.tier === tier)
const hidden = (n) => !reveal.value && (n.tier === 'truth' || n.tier === 'core')
const labelOf = (n) => (hidden(n) ? '🔒 未揭晓' : (n.label || '未命名'))
const textOf = (n) => (hidden(n) ? '推到这里才算破局，先自己猜猜。' : (n.text || ''))
const nodeById = (id) => nodes.value.find(n => n.id === id) || null
const nameOfNode = (id) => { const n = nodeById(id); return n ? labelOf(n) : '？' }

const links = computed(() => (cur.value && cur.value.links) || [])
const linkText = (l) => {
  const froms = (l.from || []).map(nameOfNode).join(' ＋ ')
  const to = l.to ? nameOfNode(l.to) : '？'
  return froms ? `${froms} ⇒ ${to}` : `（还没设条件） ⇒ ${to}`
}

const chars = computed(() => (cur.value && cur.value.chars) || [])
const progress = computed(() => chars.value
  .map(c => ({ id: c.id, name: c.name || '未命名', role: ROLES[c.role] || '其他人', n: (c.knows || []).length }))
  .sort((a, b) => b.n - a.n))
const total = computed(() => nodes.value.length)
const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '0%')

const events = computed(() => (cur.value && cur.value.events) || [])
const hero = computed(() => chars.value.find(c => c.role === 'hero') || null)

onMounted(async () => {
  try {
    const res = await fetch(`${API}/deduction?t=${Date.now()}`, { cache: 'no-store' })
    const d = await res.json()
    if (d && Array.isArray(d.cases)) {
      cases.value = d.cases
      currentId.value = d.current || (d.cases[0] && d.cases[0].id) || ''
    }
  } catch (e) { console.error(e) } finally { loading.value = false }
})
</script>

# 🔍 推理板

<div v-if="loading" class="dp-load">正在读取案件…</div>

<div v-else-if="!cur" class="dp-empty">
<div class="dp-empty-icon">🕵️</div>
<div class="dp-empty-t">还没有设局哦～</div>
<div class="dp-empty-s">去后台「推理设局台」先把真相写死，这里就会出现你的推理网络。</div>
</div>

<div v-else class="dp">
<div class="dp-bar">
<div class="dp-cases">
<span class="dp-case" v-for="c in cases" :key="c.id" :class="{ on: c.id === currentId }" @click="currentId = c.id">{{ c.title || '未命名案件' }}</span>
</div>
<button class="dp-btn" @click="reveal = !reveal">{{ reveal ? '🙈 遮住剧透' : '👁️ 我要剧透' }}</button>
</div>

<div class="dp-premise" :class="{ masked: !reveal }">
<div class="dp-pl">🧠 底层逻辑</div>
<div class="dp-pv">{{ reveal ? (cur.premise || '（作者还没写这一层）') : '这一局的底层逻辑被遮住了。想看就点右上角「我要剧透」。' }}</div>
</div>

<div class="dp-tabs">
<span class="dp-tab" v-for="ft in FTABS" :key="ft.id" :class="{ on: ftab === ft.id }" @click="ftab = ft.id">{{ ft.icon }} {{ ft.name }}</span>
</div>

<section class="dp-panel" v-if="ftab === 'truth'">
<div class="dp-pt">🧩 真相板 <span class="dp-hint">自下而上：表象 → 线索 → 真相</span></div>
<div v-for="t in TIERS" :key="t.id" class="dp-tierbox">
<div class="dp-tier" :class="'t-' + t.id">{{ t.icon }} {{ t.name }} <span class="dp-cnt">{{ nodesOf(t.id).length }}</span></div>
<div class="dp-node-grid">
<div class="dp-node" :class="['t-' + t.id, { mask: hidden(n) }]" v-for="n in nodesOf(t.id)" :key="n.id">
<div class="dp-nl">{{ labelOf(n) }}</div>
<div class="dp-nx">{{ textOf(n) }}</div>
<div class="dp-ch" v-if="n.chapter && !hidden(n)">{{ n.chapter }}</div>
</div>
</div>
</div>
<div class="dp-hint2" v-if="!nodes.length">这一局还没有节点。</div>
</section>
<section class="dp-panel" v-if="ftab === 'chars'">
<div class="dp-pt">👥 谁在查这条线</div>
<div class="dp-char" v-for="c in progress" :key="c.id">
<div class="dp-ch-line">
<span class="dp-ch-name">{{ c.name }} <span class="dp-ch-role">{{ c.role }}</span></span>
<span class="dp-ch-cnt">{{ c.n }} / {{ total }}</span>
</div>
<div class="dp-bar-bg"><i :style="{ width: pct(c.n, total) }" :class="{ hero: c.role === '主角' }"></i></div>
</div>
<div class="dp-hint2" v-if="!progress.length">还没有角色。</div>
</section>
<section class="dp-panel" v-if="ftab === 'links'">
<div class="dp-pt">⛓️ 推理链 <span class="dp-hint">凑齐左边，就能推出右边</span></div>
<div class="dp-link" v-for="(l, i) in links" :key="l.id || i">{{ linkText(l) }}</div>
<div class="dp-hint2" v-if="!links.length">还没有设置推理链。</div>
</section>

<section class="dp-panel" v-if="ftab === 'events'">
<div class="dp-pt">⚡ 干扰事件 <span class="dp-hint">别人动的手，怎么影响主角</span></div>
<div class="dp-ev" v-for="(e, i) in events" :key="e.id || i">
<span class="dp-ev-ch">{{ e.chapter || '某章' }}</span>
<span class="dp-ev-who">{{ (chars.find(c => c.id === e.charId) || {}).name || '某人' }}</span>
<span class="dp-ev-type">{{ e.type }}</span>
<span class="dp-ev-node">「{{ e.nodeId ? nameOfNode(e.nodeId) : '？' }}」</span>
<span class="dp-ev-note">{{ e.note }}</span>
</div>
<div class="dp-hint2" v-if="!events.length">目前没人下绊子。</div>
</section>

<div class="dp-foot" v-if="hero">主角「{{ hero.name }}」已掌握 {{ (hero.knows || []).length }} / {{ total }} 条线索。</div>

<div class="dp-tip">
想知道这块板怎么来的？去后台「写作 → 推理设局台」，点右上角 <b>📖 教程</b> 看完整上手步骤；
第一次进去会自动放一个示例案件（雾港渡口失踪案），点 <b>📚 载入示例</b> 还能再拿一个。
</div>
</div>

<style scoped>
.dp { margin-top: 6px; }

:global(.VPDoc .content-container) { max-width: 1100px !important; }
:global(.VPDoc.has-aside .content-container) { max-width: 1100px !important; }

.dp-tabs { display: flex; gap: 8px; flex-wrap: wrap; margin: 4px 0 14px; }
.dp-tab { padding: 6px 14px; border-radius: 8px; font-size: 12.5px; cursor: pointer; background: #252526; border: 1px solid #333; color: #999; }
.dp-tab:hover { border-color: #0e639c; color: #cfe6f7; }
.dp-tab.on { background: rgba(14,99,156,.18); border-color: #0e639c; color: #9fd2f5; font-weight: bold; }
.dp-node-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
@media (max-width: 900px) { .dp-node-grid { grid-template-columns: 1fr; } }


/* 这一页是网格板，比正文宽一点才好读 */
:deep(.VPDoc .content-container) { max-width: 1180px !important; }
:deep(.VPDoc.has-aside .content-container) { max-width: 1180px !important; }

@media (max-width: 900px) {
  :deep(.dp-grid) { grid-template-columns: 1fr; }
}
.dp-load { text-align: center; color: #888; padding: 50px; }
.dp-empty { text-align: center; padding: 46px 20px; border: 1px dashed #333; border-radius: 12px; margin-top: 16px; }
.dp-empty-icon { font-size: 34px; }
.dp-empty-t { color: #fff; font-size: 16px; font-weight: bold; margin-top: 8px; }
.dp-empty-s { color: #888; font-size: 13px; margin-top: 6px; line-height: 1.8; }

.dp-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }
.dp-cases { display: flex; gap: 8px; flex-wrap: wrap; flex: 1; }
.dp-case {
  padding: 6px 12px; border-radius: 20px; font-size: 12.5px; cursor: pointer;
  background: #252526; border: 1px solid #333; color: #999;
}
.dp-case.on { background: rgba(14, 99, 156, .2); border-color: #0e639c; color: #9fd2f5; }
.dp-btn {
  background: #0e639c; color: #fff; border: none; padding: 7px 14px;
  border-radius: 8px; font-size: 12.5px; cursor: pointer; font-weight: bold;
}
.dp-btn:hover { background: #1177bb; }

.dp-premise { background: #252526; border: 1px solid #333; border-left: 3px solid #8b5cf6; border-radius: 8px; padding: 12px 14px; margin-bottom: 14px; }
.dp-premise.masked { border-left-color: #444; }
.dp-pl { font-size: 12px; color: #8b5cf6; font-weight: bold; margin-bottom: 4px; }
.dp-premise.masked .dp-pl { color: #777; }
.dp-pv { font-size: 13px; color: #ccc; line-height: 1.8; }

.dp-grid { display: grid; grid-template-columns: 1.35fr 1fr; gap: 14px; align-items: start; }
.dp-right { display: flex; flex-direction: column; gap: 14px; }
@media (max-width: 1100px) { .dp-grid { grid-template-columns: 1fr; } }

.dp-panel { background: #252526; border: 1px solid #333; border-radius: 10px; padding: 14px; }
.dp-wide { margin-top: 14px; }
.dp-pt { color: #fff; font-size: 14px; font-weight: bold; margin-bottom: 10px; }
.dp-hint { color: #777; font-size: 11.5px; font-weight: normal; }
.dp-hint2 { color: #777; font-size: 12px; }

.dp-tierbox { margin-bottom: 12px; }
.dp-tier { font-size: 12.5px; color: #b9b9b9; margin-bottom: 6px; }
.dp-cnt { color: #666; font-size: 11px; }
.dp-node { background: #1e1e1e; border: 1px solid #333; border-left: 3px solid #444; border-radius: 7px; padding: 8px 10px; margin-bottom: 6px; }
.dp-node.mask { opacity: .6; border-left-color: #555; }
.dp-nl { color: #fff; font-size: 13px; font-weight: bold; }
.dp-nx { color: #999; font-size: 12px; line-height: 1.7; margin-top: 2px; }
.dp-ch { color: #6b7f8f; font-size: 11px; margin-top: 2px; }

.t-surface { border-left-color: #5a7d99; }
.t-clue { border-left-color: #d29922; }
.t-redherring { border-left-color: #8b5cf6; }
.t-truth { border-left-color: #2ea043; }
.t-core { border-left-color: #ef232a; }

.dp-link { background: #1e1e1e; border: 1px solid #333; border-radius: 6px; padding: 8px 10px; font-size: 12.5px; color: #cfe6f7; margin-bottom: 6px; line-height: 1.7; }

.dp-char { margin-bottom: 10px; }
.dp-ch-line { display: flex; justify-content: space-between; font-size: 12.5px; margin-bottom: 4px; }
.dp-ch-name { color: #ddd; }
.dp-ch-role { color: #0e639c; font-size: 11px; margin-left: 4px; }
.dp-ch-cnt { color: #777; font-size: 11.5px; }
.dp-bar-bg { height: 6px; background: #1a1a1a; border-radius: 4px; overflow: hidden; }
.dp-bar-bg i { display: block; height: 100%; background: linear-gradient(90deg, #6b4f12, #d29922); }
.dp-bar-bg i.hero { background: linear-gradient(90deg, #0e639c, #2ea043); }

.dp-ev { display: flex; gap: 10px; flex-wrap: wrap; align-items: baseline; font-size: 12.5px; padding: 7px 0; border-bottom: 1px dashed #2e2e2e; }
.dp-ev-ch { color: #6b7f8f; font-size: 11.5px; min-width: 60px; }
.dp-ev-who { color: #e3c98d; font-weight: bold; }
.dp-ev-type { color: #ff9d9d; font-size: 11.5px; background: rgba(239, 35, 42, .12); border: 1px solid rgba(239, 35, 42, .3); border-radius: 20px; padding: 1px 8px; }
.dp-ev-node { color: #9fd2f5; }
.dp-ev-note { color: #999; }

.dp-foot { margin-top: 16px; color: #777; font-size: 12px; }
.dp-tip { margin-top: 14px; padding: 12px 14px; background: #252526; border: 1px dashed #3a3a3a; border-radius: 8px; color: #8a929c; font-size: 12.5px; line-height: 1.9; }
.dp-tip b { color: #9fd2f5; font-weight: bold; }
</style>
