<script setup>
import { ref, computed, onMounted } from 'vue'

const API = (typeof location !== 'undefined' && ['localhost', '127.0.0.1'].includes(location.hostname))
  ? 'http://localhost:3001/api'
  : ((typeof location !== 'undefined' ? location.origin : '') + '/api')

const TYPES = [
  { id: 'global', name: '总规则', icon: '📌' },
  { id: 'zone', name: '分区规则', icon: '🚪' },
  { id: 'timed', name: '一天一次', icon: '🕛' },
  { id: 'hidden', name: '隐藏规则', icon: '🔍' }
]

const RISK = { safe: '安全', warn: '危险', dead: '致命' }
const TRUST = { true: '真', false: '假', unknown: '存疑' }

const stories = ref([])
const currentId = ref('')
const reveal = ref(typeof location !== 'undefined' && /[?&]reveal=1/.test(location.search))
const loading = ref(true)
// 功能分页：一次只看一件事；?tab=rules 可直接打开
const FTABS = [
  { id: 'plan', icon: '🏙️', name: '平面图' },
  { id: 'scenes', icon: '🗺️', name: '区域' },
  { id: 'rules', icon: '📜', name: '规则' },
  { id: 'escape', icon: '🚪', name: '逃脱' },
  { id: 'endings', icon: '🎭', name: '结局' }
]
const ftab = ref((() => {
  const m = typeof location !== 'undefined' ? /[?&]tab=([a-z]+)/.exec(location.search || '') : null
  return m && ['plan', 'scenes', 'rules', 'escape', 'endings'].includes(m[1]) ? m[1] : 'plan'
})())

const cur = computed(() => stories.value.find(s => s.id === currentId.value) || stories.value[0] || null)
const scenes = computed(() => (cur.value && cur.value.scenes) || [])
const rules = computed(() => (cur.value && cur.value.rules) || [])
const rulesOf = (t) => rules.value.filter(r => r.type === t)
const sceneName = (id) => {
  const s = scenes.value.find(x => x.id === id)
  return s ? (s.name || '未命名区域') : ''
}
const sceneOf = (id) => scenes.value.find(x => x.id === id) || null

const hiddenRule = (r) => r.type === 'hidden' && !reveal.value
const ruleText = (r) => (hiddenRule(r) ? '（这条藏在纸缝里，点「我要剧透」才看得到）' : (r.text || ''))
const trustLabel = (r) => (reveal.value ? (TRUST[r.trust] || '存疑') : '')

const floors = computed(() => (cur.value && cur.value.floors) || [])
const activeFloorId = ref('')
const activeFloor = computed(() => {
  const fs = floors.value
  return fs.find(f => f.id === activeFloorId.value) || fs[0] || null
})

// 老数据还没画平面图时，按区域临时铺一层（只读展示，不回写）
const fallbackRooms = computed(() => (scenes.value || []).map((sc, i) => ({
  id: sc.id,
  label: sc.name || '未命名区域',
  x: 50 + (i % 4) * 180,
  y: 50 + Math.floor(i / 4) * 150,
  w: 160,
  h: 120,
  risk: sc.risk || 'safe'
})))
const planRooms = computed(() => {
  const f = activeFloor.value
  if (f && (f.rooms || []).length) return f.rooms
  return fallbackRooms.value
})
const hasPlan = computed(() => planRooms.value.length > 0)

// 🔗 连线：房间中心 → 房间中心
const roomById = (id) => planRooms.value.find(r => r.id === id) || null
const centerOf = (id) => {
  const r = roomById(id)
  return r ? { x: r.x + r.w / 2, y: r.y + r.h / 2 } : { x: 0, y: 0 }
}
const edgePoint = (r, tx, ty) => {
  const cx = r.x + r.w / 2, cy = r.y + r.h / 2
  const dx = tx - cx, dy = ty - cy
  if (!dx && !dy) return { x: cx, y: cy }
  const hw = r.w / 2, hh = r.h / 2
  const k = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity)
  return { x: cx + dx * k, y: cy + dy * k }
}
const planLinks = computed(() => {
  const f = activeFloor.value
  if (!f || !(f.links || []).length) return []
  return f.links.filter(l => roomById(l.from) && roomById(l.to)).map(l => {
    const ra = roomById(l.from)
    const rb = roomById(l.to)
    const a = centerOf(l.from)
    const b = centerOf(l.to)
    const p1 = edgePoint(ra, b.x, b.y)
    const p2 = edgePoint(rb, a.x, a.y)
    return { id: l.id, x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, kind: l.kind || 'corridor' }
  })
})
const LINK_KIND = { corridor: '走廊', door: '门', stairs: '楼梯', locked: '锁住', danger: '危险' }

const escapes = computed(() => (cur.value && cur.value.escapes) || [])
const doneCount = computed(() => escapes.value.filter(e => e.done).length)
const endings = computed(() => (cur.value && cur.value.endings) || [])
const maskedEnding = (e) => !reveal.value && e.type !== 'escape'

onMounted(async () => {
  try {
    const res = await fetch(`${API}/rules-horror?t=${Date.now()}`, { cache: 'no-store' })
    const d = await res.json()
    if (d && Array.isArray(d.stories)) {
      stories.value = d.stories
      currentId.value = d.current || (d.stories[0] && d.stories[0].id) || ''
    }
  } catch (e) { console.error(e) } finally { loading.value = false }
})
</script>

# 🚪 规则怪谈

<div v-if="loading" class="rh-load">正在读取设定…</div>

<div v-else-if="!cur" class="rh-empty">
<div class="rh-empty-i">🚪</div>
<div class="rh-empty-t">还没有怪谈设定哦～</div>
<div class="rh-empty-s">去后台「写作 → 规则怪谈」，先定一个场地，再把规则一条条贴上墙。</div>
</div>

<div v-else class="rh">
<div class="rh-bar">
<div class="rh-chips">
<span class="rh-chip" v-for="s in stories" :key="s.id" :class="{ on: s.id === currentId }" @click="currentId = s.id; activeFloorId = ''">{{ s.title || '未命名故事' }}</span>
</div>
<button class="rh-btn" @click="reveal = !reveal">{{ reveal ? '🙈 遮住剧透' : '👁️ 我要剧透' }}</button>
</div>

<div class="rh-premise" :class="{ masked: !reveal }">
<div class="rh-pl">🕯️ 核心</div>
<div class="rh-pv">{{ reveal ? (cur.premise || '（还没写核心句）') : '这一局的核心被遮住了。想看就点右上角「我要剧透」。' }}</div>
<div class="rh-note" v-if="cur.settingNote && reveal">{{ cur.settingNote }}</div>
</div>

<div class="rh-tabs">
<span class="rh-tab" v-for="ft in FTABS" :key="ft.id" :class="{ on: ftab === ft.id }" @click="ftab = ft.id">{{ ft.icon }} {{ ft.name }}</span>
</div>

<section class="rh-panel" v-if="hasPlan && ftab === 'plan'">
<div class="rh-pt">🏙️ 平面图 <span class="rh-hint">作者画的区域布局</span>
<span class="rh-floors">
<span class="rh-ftab" v-for="(f, i) in floors" :key="f.id" :class="{ on: f.id === activeFloorId }" @click="activeFloorId = f.id">{{ f.name || ('F' + (i + 1)) }}</span>
</span>
</div>
<div class="rh-plan">
<svg viewBox="0 0 800 520">
<rect x="0" y="0" width="800" height="520" fill="none" stroke="#2a2a2e" stroke-width="1" />
<g class="rp-links">
<line v-for="lk in planLinks" :key="lk.id" :x1="lk.x1" :y1="lk.y1" :x2="lk.x2" :y2="lk.y2" :class="['rp-link', lk.kind]" />
</g>
<g v-for="rm in planRooms" :key="rm.id">
<rect :x="rm.x" :y="rm.y" :width="rm.w" :height="rm.h" rx="6" :class="['rp-room', rm.risk]" />
<text :x="rm.x + 10" :y="rm.y + 21" class="rp-label">{{ rm.label }}</text>
</g>
</svg>
<div class="rh-hint2" v-if="!planRooms.length">这一层还没画。</div>
<div class="rh-legend" v-if="planLinks.length">
<span><i class="corridor"></i>走廊</span><span><i class="door"></i>门</span><span><i class="stairs"></i>楼梯</span><span><i class="locked"></i>锁住</span><span><i class="danger"></i>危险</span>
</div>
</div>
</section>

<section class="rh-panel" v-if="ftab === 'scenes'">
<div class="rh-pt">🗺️ 区域 <span class="rh-hint">人能去的地方</span></div>
<div class="rh-scene" :class="sc.risk" v-for="sc in scenes" :key="sc.id">
<div class="rh-sc-h"><span class="rh-sc-n">{{ sc.name || '未命名区域' }}</span><span class="rh-risk" :class="sc.risk">{{ RISK[sc.risk] || '安全' }}</span></div>
<div class="rh-sc-d" v-if="sc.desc">{{ sc.desc }}</div>
<div class="rh-sc-m" v-if="sc.exit || sc.tip"><span v-if="sc.exit">出口：{{ sc.exit }}</span><span v-if="sc.tip && reveal">· {{ sc.tip }}</span></div>
</div>
<div class="rh-hint2" v-if="!scenes.length">还没有区域。</div>
</section>

<section class="rh-panel" v-if="ftab === 'rules'">
<div class="rh-pt">📜 规则 <span class="rh-hint">贴在墙上的东西</span></div>
<div v-for="t in TYPES" :key="t.id" class="rh-tgroup">
<div class="rh-tname">{{ t.icon }} {{ t.name }} <span class="rh-cnt">{{ rulesOf(t.id).length }}</span></div>
<div class="rh-rule" v-for="r in rulesOf(t.id)" :key="r.id" :class="[reveal ? ('t-' + r.trust) : '']">
<div class="rh-rh">
<span class="rh-code">{{ r.code || '规则' }}</span>
<span class="rh-where" v-if="r.type === 'zone'">{{ sceneName(r.sceneId) || '（未绑定区域）' }}</span>
<span class="rh-where" v-if="r.type === 'timed'">{{ r.when }}</span>
<span class="rh-trust" v-if="trustLabel(r)" :class="r.trust">{{ trustLabel(r) }}</span>
</div>
<div class="rh-rt" :class="{ blur: hiddenRule(r) }">{{ ruleText(r) }}</div>
<div class="rh-rb" v-if="r.onBreak && reveal">违反：{{ r.onBreak }}</div>
</div>
</div>
</section>

<section class="rh-panel" v-if="ftab === 'escape'">
<div class="rh-pt">🚪 逃脱条件 <span class="rh-hint">怎么才算出去</span></div>
<div class="rh-esc" v-for="e in escapes" :key="e.id" :class="{ done: e.done }">
<div class="rh-esc-h"><span class="rh-box">{{ e.done ? '✓' : '□' }}</span><span class="rh-esc-t">{{ e.title || '未命名条件' }}</span></div>
<div class="rh-esc-s" v-if="e.steps">{{ e.steps }}</div>
<div class="rh-esc-n" v-if="e.needs">需要：{{ e.needs }}</div>
</div>
<div class="rh-progress" v-if="escapes.length">已达成 {{ doneCount }} / {{ escapes.length }}</div>
<div class="rh-hint2" v-if="!escapes.length">还没有逃脱条件。</div>
</section>



<section class="rh-panel" v-if="ftab === 'endings'">
<div class="rh-pt">🎭 结局 <span class="rh-hint">走到最后会怎样</span></div>
<div class="rh-end" v-for="e in endings" :key="e.id" :class="{ masked: maskedEnding(e) }">
<div class="rh-end-h"><span class="rh-end-n">{{ maskedEnding(e) ? '🔒 未揭晓' : (e.name || '未命名结局') }}</span><span class="rh-end-t">{{ maskedEnding(e) ? '' : ({ escape: '逃出', death: '死亡', assimilate: '同化', other: '其他' }[e.type] || '其他') }}</span></div>
<div class="rh-end-d">{{ maskedEnding(e) ? '看完正篇再来点「我要剧透」。' : (e.desc || '') }}</div>
</div>
<div class="rh-hint2" v-if="!endings.length">还没有结局。</div>
</section>
</div>

<div class="rh-tip">
这块板来自后台「写作 → 规则怪谈」。想自己写一个，去那里点「📖 教程」；
第一次进去点「📚 载入示例」，会给你两个现成案例（老小区 / 末班地铁）。
</div>

<style scoped>
.rh { margin-top: 6px; }

:global(.VPDoc .content-container) { max-width: 1200px !important; }
:global(.VPDoc.has-aside .content-container) { max-width: 1200px !important; }
.rh-load { text-align: center; color: #888; padding: 50px; }
.rh-empty { text-align: center; padding: 46px 20px; border: 1px dashed #333; border-radius: 12px; margin-top: 16px; }
.rh-empty-i { font-size: 34px; }
.rh-empty-t { color: #fff; font-size: 16px; font-weight: bold; margin-top: 8px; }
.rh-empty-s { color: #888; font-size: 13px; margin-top: 6px; line-height: 1.8; }

.rh-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }
.rh-chips { display: flex; gap: 8px; flex-wrap: wrap; flex: 1; }
.rh-chip { padding: 6px 12px; border-radius: 20px; font-size: 12.5px; cursor: pointer; background: #252526; border: 1px solid #333; color: #999; }
.rh-chip.on { background: rgba(229, 90, 46, .16); border-color: #e55a2e; color: #ffb59b; }
.rh-btn { background: #e55a2e; color: #fff; border: none; padding: 7px 14px; border-radius: 8px; font-size: 12.5px; cursor: pointer; font-weight: bold; }
.rh-btn:hover { background: #f26a3d; }

.rh-premise { background: #252526; border: 1px solid #333; border-left: 3px solid #e55a2e; border-radius: 8px; padding: 12px 14px; margin-bottom: 14px; }
.rh-premise.masked { border-left-color: #444; }
.rh-pl { font-size: 12px; color: #e55a2e; font-weight: bold; margin-bottom: 4px; }
.rh-premise.masked .rh-pl { color: #777; }
.rh-pv { font-size: 13.5px; color: #ddd; line-height: 1.9; }
.rh-note { font-size: 12px; color: #8a8a8a; margin-top: 6px; line-height: 1.8; }

.rh-grid { display: grid; grid-template-columns: 1fr 1.25fr 1fr; gap: 14px; align-items: start; }
@media (max-width: 1150px) { .rh-grid { grid-template-columns: 1fr; } }

.rh-panel { background: #252526; border: 1px solid #333; border-radius: 10px; padding: 14px; }
.rh-wide { margin-top: 14px; }
.rh-pt { color: #fff; font-size: 14px; font-weight: bold; margin-bottom: 10px; }
.rh-hint { color: #777; font-size: 11.5px; font-weight: normal; }
.rh-hint2 { color: #777; font-size: 12px; }

.rh-scene { background: #1e1e1e; border: 1px solid #333; border-left: 3px solid #444; border-radius: 8px; padding: 9px 11px; margin-bottom: 8px; }
.rh-scene.safe { border-left-color: #2ea043; }
.rh-scene.warn { border-left-color: #d29922; }
.rh-scene.dead { border-left-color: #ef232a; }
.rh-sc-h { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.rh-sc-n { color: #fff; font-size: 13px; font-weight: bold; }
.rh-risk { font-size: 10.5px; padding: 1px 7px; border-radius: 10px; border: 1px solid #444; color: #999; }
.rh-risk.safe { color: #7fdc9a; border-color: rgba(46,160,67,.5); }
.rh-risk.warn { color: #e3c98d; border-color: rgba(210,153,34,.5); }
.rh-risk.dead { color: #ff9d9d; border-color: rgba(239,35,42,.5); }
.rh-sc-d { color: #999; font-size: 12px; line-height: 1.8; margin-top: 3px; }
.rh-sc-m { color: #6b7f8f; font-size: 11px; margin-top: 3px; }

.rh-tgroup { margin-bottom: 12px; }
.rh-tname { font-size: 12.5px; color: #b9b9b9; margin-bottom: 6px; }
.rh-cnt { color: #666; font-size: 11px; }
.rh-rule { background: #1e1e1e; border: 1px solid #333; border-left: 3px solid #4a4a4a; border-radius: 8px; padding: 9px 11px; margin-bottom: 7px; }
.rh-rule.t-true { border-left-color: #2ea043; }
.rh-rule.t-false { border-left-color: #ef232a; }
.rh-rule.t-unknown { border-left-color: #666; }
.rh-rh { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 3px; }
.rh-code { color: #d29922; font-size: 11.5px; font-weight: bold; }
.rh-where { color: #6b7f8f; font-size: 11px; }
.rh-trust { margin-left: auto; font-size: 10.5px; padding: 1px 7px; border-radius: 10px; }
.rh-trust.true { color: #7fdc9a; background: rgba(46,160,67,.14); }
.rh-trust.false { color: #ff9d9d; background: rgba(239,35,42,.14); }
.rh-trust.unknown { color: #aaa; background: rgba(150,150,150,.12); }
.rh-rt { color: #ddd; font-size: 12.5px; line-height: 1.9; }
.rh-rt.blur { color: #666; font-style: italic; }
.rh-rb { color: #ff9d9d; font-size: 11.5px; margin-top: 4px; }

.rh-esc { background: #1e1e1e; border: 1px solid #333; border-radius: 8px; padding: 9px 11px; margin-bottom: 8px; }
.rh-esc.done { opacity: .6; border-color: rgba(46,160,67,.5); }
.rh-esc-h { display: flex; gap: 8px; align-items: baseline; }
.rh-box { color: #2ea043; font-weight: bold; }
.rh-esc-t { color: #fff; font-size: 13px; font-weight: bold; }
.rh-esc.done .rh-esc-t { text-decoration: line-through; }
.rh-esc-s { color: #999; font-size: 12px; line-height: 1.8; margin-top: 3px; }
.rh-esc-n { color: #6b7f8f; font-size: 11px; margin-top: 3px; }
.rh-progress { color: #888; font-size: 12px; margin-top: 4px; }

.rh-tabs { display: flex; gap: 8px; flex-wrap: wrap; margin: 4px 0 14px; }
.rh-tab { padding: 6px 14px; border-radius: 8px; font-size: 12.5px; cursor: pointer; background: #252526; border: 1px solid #333; color: #999; }
.rh-tab:hover { border-color: #e55a2e; color: #ffb59b; }
.rh-tab.on { background: rgba(229,90,46,.16); border-color: #e55a2e; color: #ffb59b; font-weight: bold; }

.rh-floors { margin-left: auto; display: flex; gap: 6px; flex-wrap: wrap; }
.rh-ftab { font-size: 11px; padding: 2px 9px; border-radius: 12px; border: 1px solid #333; color: #999; cursor: pointer; }
.rh-ftab.on { border-color: #e55a2e; color: #ffb59b; background: rgba(229,90,46,.12); }
.rh-plan { background: #161618; border: 1px solid #2f2f33; border-radius: 10px; padding: 8px; }
.rh-plan svg { width: 100%; height: auto; display: block; }
.rp-room { fill: rgba(90,125,153,.14); stroke: #4a6b85; stroke-width: 1.6; }
.rp-room.safe { fill: rgba(46,160,67,.13); stroke: #2ea043; }
.rp-room.warn { fill: rgba(210,153,34,.13); stroke: #d29922; }
.rp-room.dead { fill: rgba(239,35,42,.12); stroke: #ef232a; }

.rp-links .rp-link { stroke: #55707f; stroke-width: 7; stroke-linecap: round; opacity: .5; }
.rp-links .rp-link.door { stroke: #8a8f98; stroke-width: 4; stroke-dasharray: 7 5; opacity: .75; }
.rp-links .rp-link.stairs { stroke: #7f6ab0; stroke-width: 6; stroke-dasharray: 3 4; opacity: .75; }
.rp-links .rp-link.locked { stroke: #ef232a; stroke-width: 5; stroke-dasharray: 8 6; opacity: .8; }
.rp-links .rp-link.danger { stroke: #d29922; stroke-width: 6; stroke-dasharray: 2 5; opacity: .8; }
.rh-legend { display: flex; gap: 14px; flex-wrap: wrap; font-size: 11px; color: #777; margin-top: 8px; }
.rh-legend i { display: inline-block; width: 20px; height: 0; border-top: 3px solid #55707f; margin-right: 5px; vertical-align: middle; }
.rh-legend i.door { border-top-style: dashed; border-top-color: #8a8f98; }
.rh-legend i.stairs { border-top-style: dotted; border-top-color: #7f6ab0; }
.rh-legend i.locked { border-top-style: dashed; border-top-color: #ef232a; }
.rh-legend i.danger { border-top-style: dotted; border-top-color: #d29922; }
.rp-label { fill: #dcdcdc; font-size: 12.5px; font-family: 'Microsoft YaHei', sans-serif; }

.rh-end { background: #1e1e1e; border: 1px solid #333; border-radius: 8px; padding: 11px 14px; margin-bottom: 10px; }
.rh-end.masked { opacity: .55; }
.rh-end-h { display: flex; justify-content: space-between; gap: 8px; }
.rh-end-n { color: #fff; font-size: 13px; font-weight: bold; }
.rh-end-t { color: #6b7f8f; font-size: 11px; }
.rh-end-d { color: #999; font-size: 12px; line-height: 1.9; margin-top: 4px; white-space: pre-line; }

.rh-tip { margin-top: 14px; padding: 12px 14px; background: #252526; border: 1px dashed #3a3a3a; border-radius: 8px; color: #8a929c; font-size: 12.5px; line-height: 1.9; }
</style>
