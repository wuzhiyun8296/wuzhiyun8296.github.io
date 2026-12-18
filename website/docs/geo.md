<script setup>
import { ref, computed, onMounted } from 'vue'

const API = (typeof location !== 'undefined' && ['localhost', '127.0.0.1'].includes(location.hostname))
  ? 'http://localhost:3001/api'
  : ((typeof location !== 'undefined' ? location.origin : '') + '/api')

const NATION_RADAR = ['军事', '经济', '宗教', '魔法', '民心', '外交']
const CITY_RADAR = ['治安', '商贸', '防御', '魔法', '交通', '繁华']

const loading = ref(true)
const error = ref('')
const doc = ref({ nations: [], cities: [] })
const tab = ref((() => {
  const m = typeof location !== 'undefined' ? /[?&]tab=(nation|city|atlas)/.exec(location.search || '') : null
  return m ? m[1] : 'nation'
})())
const focusCity = ref('')

const nations = computed(() => doc.value.nations || [])
const cities = computed(() => doc.value.cities || [])
const hasAny = computed(() => nations.value.length > 0 || cities.value.length > 0)
const cityById = (id) => cities.value.find((c) => c.id === id) || null
const citiesOf = (nid) => cities.value.filter((c) => c.nationId === nid)
const freeCities = computed(() => cities.value.filter((c) => !c.nationId || !nations.value.some((n) => n.id === c.nationId)))
const nationName = (c) => {
  if (!c.nationId) return '独立城邦'
  const n = nationById(c.nationId)
  return n ? (n.icon ? n.icon + ' ' : '') + (n.name || '未命名国家') : '归属未知'
}
const nationById = (id) => nations.value.find((n) => n.id === id) || null
const num = (v) => { const x = Number(v); return isNaN(x) ? 0 : Math.max(0, Math.min(10, x)) }
const xy = (i, n, v, cx = 70, cy = 62, R = 40) => {
  const a = -Math.PI / 2 + i * 2 * Math.PI / (n || 1)
  const r = (v / 10) * R
  return [cx + Math.cos(a) * r, cy + Math.sin(a) * r]
}
const radarGrid = (dims) => [10, 7.5, 5, 2.5].map((v) => dims.map((d, i) => xy(i, dims.length, v).map((n) => n.toFixed(1)).join(',')).join(' '))
const radarAxes = (dims) => dims.map((d, i) => { const p = xy(i, dims.length, 10); return { x2: p[0], y2: p[1] } })
const radarPts = (dims, vals) => dims.map((d, i) => xy(i, dims.length, num(vals && vals[d])).map((n) => n.toFixed(1)).join(',')).join(' ')
const radarLabels = (dims) => dims.map((d, i) => { const p = xy(i, dims.length, 11.8); return { t: d, x: p[0], y: p[1] + 2, anchor: p[0] > 80 ? 'start' : p[0] < 60 ? 'end' : 'middle' } })

const openCityOfNation = (c) => { tab.value = 'city'; focusCity.value = c.id; if (typeof document !== 'undefined') setTimeout(() => { const el = document.getElementById('city-' + c.id); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' }) }, 60) }

// 某个国家的地图：域 › 区 › 城市（没填域的归到「未划入域」并放最后）
const mapTree = (nid) => {
  const out = []
  citiesOf(nid).forEach((c) => {
    const r = (c.region || '').trim() || '未划入域'
    const a = (c.area || '').trim()
    let g = out.find((x) => x.region === r)
    if (!g) { g = { region: r, areas: [] }; out.push(g) }
    let ar = g.areas.find((x) => x.area === a)
    if (!ar) { ar = { area: a, cities: [] }; g.areas.push(ar) }
    ar.cities.push(c)
  })
  out.sort((x, y) => (x.region === '未划入域' ? 1 : 0) - (y.region === '未划入域' ? 1 : 0))
  return out
}
const placeOf = (c) => [(c.region || '').trim() || '未划入域', (c.area || '').trim()].filter(Boolean).join(' · ')

async function load() {
  loading.value = true
  error.value = ''
  try {
    const res = await fetch(API + '/geo?t=' + Date.now())
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const j = await res.json()
    if (j && j.success) doc.value = { nations: j.nations || [], cities: j.cities || [] }
  } catch (e) {
    error.value = '读取失败：' + e.message
  } finally {
    loading.value = false
  }
}
onMounted(load)
</script>

<div class="geo">
  <h1 class="geo-title">🗺️ 城市与国家</h1>
  <p class="geo-sub">国家定规矩，城市过日子。这里只读展示你在后台「写作 → 城国设计台」里写下的内容。</p>
  <div v-if="loading" class="geo-tip">正在读取城国设定…</div>
  <div v-else-if="error" class="geo-tip geo-err">{{ error }}</div>
  <template v-else>
    <div v-if="!hasAny" class="geo-empty">
      <div class="geo-empty-ico">🏙️</div>
      <h3>还没有设计国家和城市哦～</h3>
      <p>去后台「写作 → 城国设计台」先建一个国家或者一座城，这里就会亮起来。</p>
    </div>
    <template v-else>
      <div class="geo-tabs">
        <button class="geo-tab" :class="{ on: tab === 'nation' }" @click="tab = 'nation'">🏛️ 国家 <span class="geo-n">{{ nations.length }}</span></button>
        <button class="geo-tab" :class="{ on: tab === 'city' }" @click="tab = 'city'">🏙️ 城市 <span class="geo-n">{{ cities.length }}</span></button>
        <button class="geo-tab" :class="{ on: tab === 'atlas' }" @click="tab = 'atlas'">🗺️ 版图</button>
      </div>
      <!-- 国家 -->
      <div v-if="tab === 'nation'">
        <div v-if="!nations.length" class="geo-tip">还没有国家。这个世界也许只有几座孤城。</div>
        <div class="geo-card" v-for="n in nations" :key="n.id">
          <div class="geo-head">
            <div class="geo-ico">{{ n.icon || '🏛️' }}</div>
            <div class="geo-headmain">
              <div class="geo-name">{{ n.name || '未命名国家' }} <span class="geo-gov">{{ n.gov }}</span></div>
              <div class="geo-meta">
                <span v-if="n.capital">🏰 首都 {{ n.capital }}</span>
                <span v-if="n.pop">👥 {{ n.pop }}</span>
                <span v-if="n.races">🧬 {{ n.races }}</span>
                <span v-if="n.religion">⛪ {{ n.religion }}</span>
              </div>
              <div class="geo-logline" v-if="n.logline">{{ n.logline }}</div>
            </div>
            <svg class="geo-radar" viewBox="0 0 140 128" aria-hidden="true">
              <polygon v-for="(g, i) in radarGrid(NATION_RADAR)" :key="'g' + i" :points="g" fill="none" stroke="#333" stroke-width="0.6" />
              <line v-for="(a, i) in radarAxes(NATION_RADAR)" :key="'a' + i" x1="70" y1="62" :x2="a.x2" :y2="a.y2" stroke="#2c2c2c" stroke-width="0.6" />
              <polygon :points="radarPts(NATION_RADAR, n.radar)" fill="#e0a13a33" stroke="#e0a13a" stroke-width="1.4" />
              <text v-for="(l, i) in radarLabels(NATION_RADAR)" :key="'t' + i" :x="l.x" :y="l.y" :text-anchor="l.anchor" font-size="6.6" fill="#8a8a8a">{{ l.t }}</text>
            </svg>
          </div>
          <div class="geo-tension" v-if="n.tension">⚖️ {{ n.tension }}</div>
          <div class="geo-free" v-if="(n.free || '').trim()">{{ n.free }}</div>
          <div class="geo-facts">
            <div v-if="n.resources"><b>资源与产业</b><span>{{ n.resources }}</span></div>
            <div v-if="n.army"><b>军力</b><span>{{ n.army }}</span></div>
            <div v-if="n.history"><b>历史沿革</b><span>{{ n.history }}</span></div>
          </div>
          <div class="geo-rel" v-if="(n.relations || []).length">
            <span class="geo-rel-t">外交</span>
            <span class="geo-chip" v-for="(r, i) in n.relations" :key="i">{{ r.to || '？' }} · {{ r.kind }}<template v-if="r.note"><span class="geo-note"> — {{ r.note }}</span></template></span>
          </div>
          <div class="geo-cities" v-if="citiesOf(n.id).length">
            <span class="geo-cities-t">名下城市</span>
            <span class="geo-city-pill" v-for="c in citiesOf(n.id)" :key="c.id" @click="openCityOfNation(c)">🏙️ {{ c.name || '未命名' }}<span class="geo-kind">{{ c.kind }}</span></span>
          </div>
        </div>
      </div>
      <!-- 城市 -->
      <div v-if="tab === 'city'">
        <div v-if="!cities.length" class="geo-tip">还没有城市。去后台建一座主角一定会去的城吧。</div>
        <div class="geo-card" v-for="c in cities" :key="c.id" :id="'city-' + c.id" :class="{ 'geo-focus': focusCity === c.id }">
          <div class="geo-head">
            <div class="geo-headmain">
              <div class="geo-name">🏙️ {{ c.name || '未命名城市' }} <span class="geo-gov geo-gov-b">{{ c.kind }}</span> <span class="geo-own">{{ nationName(c) }}</span></div>
              <div class="geo-meta">
                <span v-if="c.region || c.area" class="geo-place">📍 {{ placeOf(c) }}<template v-if="c.nationId"> · {{ (nationById(c.nationId) || {}).name || '' }}</template></span>
                <span v-if="c.pop">👥 {{ c.pop }}</span>
                <span v-if="c.terrain">⛰️ {{ c.terrain }}</span>
                <span v-if="c.wall">🧱 {{ c.wall }}<template v-if="c.gates"> · {{ c.gates }} 门</template></span>
              </div>
              <div class="geo-quote" v-if="c.impression">{{ c.impression }}</div>
            </div>
            <svg class="geo-radar" viewBox="0 0 140 128" aria-hidden="true">
              <polygon v-for="(g, i) in radarGrid(CITY_RADAR)" :key="'g' + i" :points="g" fill="none" stroke="#333" stroke-width="0.6" />
              <line v-for="(a, i) in radarAxes(CITY_RADAR)" :key="'a' + i" x1="70" y1="62" :x2="a.x2" :y2="a.y2" stroke="#2c2c2c" stroke-width="0.6" />
              <polygon :points="radarPts(CITY_RADAR, c.radar)" fill="#4aa3ff33" stroke="#4aa3ff" stroke-width="1.4" />
              <text v-for="(l, i) in radarLabels(CITY_RADAR)" :key="'t' + i" :x="l.x" :y="l.y" :text-anchor="l.anchor" font-size="6.6" fill="#8a8a8a">{{ l.t }}</text>
            </svg>
          </div>
          <div class="geo-tension" v-if="c.tension">⚖️ {{ c.tension }}</div>
          <div class="geo-free" v-if="(c.free || '').trim()">{{ c.free }}</div>
          <div class="geo-facts">
            <div v-if="c.position"><b>位置与交通</b><span>{{ c.position }}</span></div>
            <div v-if="(c.districts || []).length"><b>街区</b><span><template v-for="(d, i) in c.districts" :key="i"><span class="geo-chip">{{ d.name || '？' }}<template v-if="d.note"><span class="geo-note"> — {{ d.note }}</span></template></span></template></span></div>
            <div v-if="(c.spots || []).length"><b>关键地点</b><span><template v-for="(s, i) in c.spots" :key="i"><span class="geo-chip geo-chip-b">{{ s.name || '？' }}<span class="geo-spotk">{{ s.kind }}</span><template v-if="s.note"><span class="geo-note"> — {{ s.note }}</span></template></span></template></span></div>
            <div v-if="(c.hazards || []).length"><b>危险</b><span><span class="geo-chip geo-chip-r" v-for="(h, i) in c.hazards" :key="i">{{ h }}</span></span></div>
          </div>
        </div>
      </div>
      <!-- 版图 -->
      <div v-if="tab === 'atlas'">
        <div class="geo-map">
          <div class="geo-map-row" v-for="n in nations" :key="n.id">
            <div class="geo-map-nation">
              <span class="geo-map-ico">{{ n.icon || '🏛️' }}</span>
              <div>
                <div class="geo-map-name">{{ n.name || '未命名国家' }} <span class="geo-gov">{{ n.gov }}</span></div>
                <div class="geo-map-sub">首都 {{ n.capital || '—' }} · {{ citiesOf(n.id).length }} 座城市</div>
              </div>
            </div>
            <div class="geo-map-tree">
              <span v-if="!citiesOf(n.id).length" class="geo-map-none">名下还没有城市</span>
              <div class="geo-branch" v-for="g in mapTree(n.id)" :key="g.region">
                <div class="geo-branch-r">🗺️ {{ g.region }}</div>
                <div class="geo-branch-in" v-for="(ar, ai) in g.areas" :key="ai">
                  <div class="geo-branch-a" v-if="ar.area">▸ {{ ar.area }}</div>
                  <div class="geo-map-cities">
                    <span class="geo-city-pill" v-for="c in ar.cities" :key="c.id" @click="openCityOfNation(c)">🏙️ {{ c.name || '未命名' }}<span class="geo-kind">{{ c.kind }}</span></span>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div class="geo-map-row geo-map-free" v-if="freeCities.length">
            <div class="geo-map-nation"><span class="geo-map-ico">🏝️</span><div><div class="geo-map-name">不属于任何国家的城市</div><div class="geo-map-sub">独立城邦 · 自由市 · 三不管地带</div></div></div>
            <div class="geo-map-cities">
              <span class="geo-city-pill" v-for="c in freeCities" :key="c.id" @click="openCityOfNation(c)">🏙️ {{ c.name || '未命名' }}<span class="geo-kind">{{ c.kind }}</span></span>
            </div>
          </div>
        </div>
        <div class="geo-foot">想看细节？点城市名就会跳到它的那一张。</div>
      </div>
    </template>
  </template>
</div>

<style scoped>
.geo { margin-top: 8px; }
:global(.VPDoc .content-container) { max-width: 1100px !important; }
:global(.VPDoc.has-aside .content-container) { max-width: 1100px !important; }
.geo-title { font-size: 30px; font-weight: 700; color: #fff; margin: 0 0 6px; border-bottom: none; padding: 0; line-height: 1.3; }
.geo-sub { color: #888; font-size: 13.5px; margin: 0 0 16px; }
.geo-tip { color: #888; padding: 26px 0; text-align: center; }
.geo-err { color: #ff8a8a; }
.geo-empty { background: #212123; border: 1px dashed #3a3a3d; border-radius: 12px; padding: 40px 18px; text-align: center; margin-top: 10px; }
.geo-empty-ico { font-size: 38px; }
.geo-empty h3 { color: #eee; margin: 8px 0 6px; font-size: 18px; }
.geo-empty p { color: #888; font-size: 13px; margin: 0; }
.geo-tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
.geo-tab { background: #252526; border: 1px solid #333; color: #aaa; border-radius: 8px; padding: 7px 14px; font-size: 13px; cursor: pointer; }
.geo-tab:hover { color: #ddd; border-color: #4a4a4e; }
.geo-tab.on { border-color: #4aa3ff; color: #cfe6ff; background: #1f2c3a; font-weight: 600; }
.geo-n { opacity: .6; font-size: 12px; margin-left: 3px; }

.geo-card { background: #242426; border: 1px solid #333; border-radius: 12px; padding: 16px 18px; margin-bottom: 14px; }
.geo-focus { border-color: #4aa3ff; box-shadow: 0 0 0 1px #4aa3ff55; }
.geo-head { display: flex; gap: 12px; align-items: flex-start; }
.geo-ico { font-size: 32px; line-height: 1; flex: 0 0 auto; }
.geo-headmain { flex: 1 1 auto; min-width: 0; }
.geo-name { color: #fff; font-size: 18px; font-weight: 700; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; line-height: 1.4; }
.geo-gov { font-size: 11.5px; font-weight: 500; background: #453a1e; color: #f0d08c; padding: 1px 9px; border-radius: 10px; }
.geo-gov-b { background: #1f2c3a; color: #9fd0ff; }
.geo-own { font-size: 12px; font-weight: 500; color: #999; }
.geo-meta { color: #8f8f8f; font-size: 12.5px; margin-top: 4px; display: flex; gap: 12px; flex-wrap: wrap; }
.geo-radar { width: 176px; height: 162px; flex: 0 0 176px; }
.geo-logline { color: #cfe3f5; font-size: 14px; margin-top: 8px; line-height: 1.65; }
.geo-quote { color: #d6d6d6; font-size: 13.5px; margin-top: 8px; line-height: 1.7; padding: 7px 12px; border-left: 2px solid #4aa3ff77; background: #1e2228; border-radius: 0 6px 6px 0; }
.geo-tension { color: #d9b3b3; font-size: 13px; margin-top: 8px; line-height: 1.65; }
.geo-free { white-space: pre-wrap; color: #c9c9c9; font-size: 13px; line-height: 1.8; margin-top: 10px; padding: 10px 12px; background: #1e1e1e; border-radius: 8px; border: 1px solid #2c2c2e; }
.geo-facts { margin-top: 10px; border-top: 1px solid #2c2c2e; padding-top: 10px; }
.geo-facts > div { display: flex; gap: 10px; margin-bottom: 6px; font-size: 13px; line-height: 1.75; }
.geo-facts b { flex: 0 0 78px; color: #7d7d7d; font-weight: 500; font-size: 12.5px; }
.geo-facts span { flex: 1 1 auto; min-width: 0; color: #bdbdbd; }
.geo-rel, .geo-cities { margin-top: 8px; display: flex; gap: 7px; flex-wrap: wrap; align-items: center; }
.geo-rel-t, .geo-cities-t { font-size: 12px; color: #7d7d7d; flex: 0 0 66px; }
.geo-chip { display: inline-block; font-size: 12px; background: #2a2a2e; color: #bbb; padding: 1px 8px; border-radius: 6px; margin: 2px 5px 2px 0; line-height: 1.65; vertical-align: top; }
.geo-chip-b { background: #1f2c3a; color: #a9d3ff; }
.geo-chip-r { background: #402526; color: #f0a8a8; }
.geo-note { color: #888; }
.geo-spotk { margin-left: 6px; font-size: 11px; color: #7fa9d0; opacity: .9; }
.geo-city-pill { cursor: pointer; display: inline-block; background: #1f2c3a; border: 1px solid #2b4257; color: #9fd0ff; font-size: 12.5px; padding: 3px 11px; border-radius: 12px; margin: 2px 6px 2px 0; }
.geo-city-pill:hover { background: #26425e; }
.geo-kind { opacity: .7; font-size: 11.5px; margin-left: 5px; }
.geo-placen { opacity: .65; font-size: 11px; margin-left: 7px; }
.geo-place { color: #c9b27c; }

.geo-map { background: #242426; border: 1px solid #333; border-radius: 12px; padding: 6px 18px; }
.geo-map-row { display: flex; gap: 16px; padding: 14px 0; border-bottom: 1px dashed #2f2f31; flex-wrap: wrap; }
.geo-map-row:last-child { border-bottom: none; }
.geo-map-nation { flex: 0 0 250px; display: flex; gap: 10px; align-items: flex-start; }
.geo-map-ico { font-size: 24px; line-height: 1.1; }
.geo-map-name { color: #fff; font-size: 15px; font-weight: 600; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.geo-map-sub { color: #888; font-size: 12px; margin-top: 3px; }
.geo-map-cities { flex: 1 1 auto; display: flex; flex-wrap: wrap; align-items: center; min-width: 0; }
.geo-map-tree { flex: 1 1 300px; min-width: 0; }
.geo-branch { margin-bottom: 4px; }
.geo-branch-r { color: #e0c58a; font-size: 13.5px; font-weight: 600; margin: 2px 0; }
.geo-branch-a { color: #9db4cc; font-size: 12.5px; margin: 2px 0 0 16px; }
.geo-branch-in { margin-left: 16px; }
.geo-map-none { color: #777; font-size: 12.5px; }
.geo-map-free .geo-map-name { color: #ccc; }
.geo-foot { color: #777; font-size: 12.5px; margin-top: 10px; }
@media (max-width: 640px) {
  .geo-head { flex-wrap: wrap; }
  .geo-radar { flex: 0 0 100%; width: 190px; height: 172px; margin: 0 auto; }
  .geo-facts > div { flex-direction: column; gap: 0; }
  .geo-facts b { flex: none; }
  .geo-map-nation { flex: 1 1 100%; }
}
</style>
