<script setup>
import { ref, onMounted } from 'vue'
const characters = ref([])
const loading = ref(true)

// 🕸️ 雷达图：和后台同一套逻辑（默认 6 维，0-10）
const DEFAULT_DIMS = ['力量', '敏捷', '体质', '智力', '意志', '魅力']

const normalizeDims = (radar) => {
  const arr = Array.isArray(radar) ? radar.filter((x) => x && typeof x === 'object') : []
  if (arr.length < 3) return DEFAULT_DIMS.map((name) => ({ name, value: 5 }))
  return arr.slice(0, 12).map((x) => ({
    name: String(x.name == null ? '' : x.name).slice(0, 6) || '属性',
    value: Math.max(0, Math.min(10, Number(x.value) || 0))
  }))
}

const buildRadar = (radar, size = 140) => {
  const dims = normalizeDims(radar)
  const n = dims.length
  const c = size / 2
  const r = Math.max(18, size / 2 - 26)
  const angle = (i) => -Math.PI / 2 + (i * 2 * Math.PI) / n
  const pt = (i, v) => {
    const rr = (r * Math.max(0, Math.min(10, Number(v) || 0))) / 10
    return [c + rr * Math.cos(angle(i)), c + rr * Math.sin(angle(i))]
  }
  const ring = (v) => dims.map((_, i) => pt(i, v).join(',')).join(' ')
  return {
    size,
    rings: [2, 4, 6, 8, 10].map(ring),
    axes: dims.map((_, i) => {
      const p2 = pt(i, 10)
      return { x1: c, y1: c, x2: p2[0], y2: p2[1] }
    }),
    poly: dims.map((d, i) => pt(i, d.value).join(',')).join(' '),
    dots: dims.map((d, i) => {
      const p2 = pt(i, d.value)
      return { cx: p2[0], cy: p2[1] }
    }),
    labels: dims.map((d, i) => {
      const rr = r + 12
      return {
        x: c + rr * Math.cos(angle(i)),
        y: c + rr * Math.sin(angle(i)) + 3.2,
        text: d.name
      }
    })
  }
}

onMounted(async () => {
  try {
    const res = await fetch('/public/characters.json')
    if (res.ok) {
      const list = await res.json()
      characters.value = list.map((c) => ({ ...c, _radar: buildRadar(c.radar, 140) }))
    }
  } catch (e) { console.error(e) } finally { loading.value = false }
})
</script>

# 👤 人物图鉴

<div v-if="loading" style="text-align:center; padding:50px; color:#888;">正在读取档案...</div>

<div v-else class="char-grid">
  <div class="char-card" v-for="(char, index) in characters" :key="index">
    <div class="char-avatar">
      <img v-if="char.image" :src="char.image" alt="avatar" />
      <div v-else class="default-avatar">{{ char.name.charAt(0) }}</div>
    </div>
    <div class="char-info">
      <div class="char-faction">{{ char.faction || '无阵营' }} · {{ char.title || '神秘人' }}</div>
      <h3>{{ char.name }}</h3>
      <p>{{ char.description }}</p>
    </div>
    <div class="char-radar" v-if="char._radar">
      <svg :width="char._radar.size" :height="char._radar.size"
           :viewBox="'0 0 ' + char._radar.size + ' ' + char._radar.size">
        <polygon v-for="(ring, i) in char._radar.rings" :key="'r' + i"
                 :points="ring" fill="none" stroke="#333" stroke-width="1"></polygon>
        <line v-for="(ax, i) in char._radar.axes" :key="'a' + i"
              :x1="ax.x1" :y1="ax.y1" :x2="ax.x2" :y2="ax.y2" stroke="#2f2f2f" stroke-width="1"></line>
        <polygon :points="char._radar.poly" fill="#0e639c" fill-opacity="0.28" stroke="#0e639c" stroke-width="1.5"></polygon>
        <circle v-for="(d, i) in char._radar.dots" :key="'d' + i" :cx="d.cx" :cy="d.cy" r="2.3" fill="#0e639c"></circle>
        <text v-for="(lbl, i) in char._radar.labels" :key="'l' + i"
              :x="lbl.x" :y="lbl.y" text-anchor="middle" font-size="9.5" fill="#9aa1ab">{{ lbl.text }}</text>
      </svg>
    </div>
  </div>

  <div v-if="characters.length === 0" style="grid-column: 1/-1; text-align:center; color:#888; padding:50px;">
    暂无人物档案，请去后台添加。
  </div>
</div>

<style scoped>
.char-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 20px;
  margin-top: 30px;
}

.char-card {
  background: var(--vp-c-bg-soft, #252526);
  border: 1px solid #333;
  border-radius: 12px;
  padding: 16px;
  display: flex;
  flex-wrap: wrap;
  gap: 15px;
  transition: transform 0.3s, border-color 0.3s, box-shadow 0.3s;
}

.char-card:hover {
  transform: translateY(-4px);
  border-color: var(--vp-c-brand-1, #0e639c);
  box-shadow: 0 8px 20px rgba(0,0,0,0.3);
}

.char-avatar img, .default-avatar {
  width: 70px;
  height: 70px;
  border-radius: 50%;
  object-fit: cover;
  border: 2px solid #444;
}

.default-avatar {
  background: #333;
  color: #888;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 28px;
  font-weight: bold;
}

.char-info {
  flex: 1;
  min-width: 0;
}

.char-faction {
  font-size: 12px;
  color: var(--vp-c-brand-1, #0e639c);
  font-weight: bold;
  margin-bottom: 4px;
}

.char-info h3 {
  margin: 0 0 8px 0;
  color: #fff;
  font-size: 18px;
  border: none;
  padding: 0;
}

.char-info p {
  margin: 0;
  color: #aaa;
  font-size: 13px;
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.char-radar {
  flex: 1 1 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  margin-top: 4px;
  padding-top: 10px;
  border-top: 1px dashed #333;
  opacity: 0.92;
}

.char-info { min-width: 140px; }

@media (max-width: 640px) {
  .char-radar { padding-top: 8px; }
}
</style>