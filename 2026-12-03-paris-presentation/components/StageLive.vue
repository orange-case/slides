<script setup lang="ts">
// The live game, drawn by the deck itself from the Pi's OTel stores: VictoriaMetrics
// for acceleration, thresholds, alive state, rumble warnings, shields and tempo;
// Jaeger for the agent's applied decisions. Read through the deck's dev-server
// proxy (/pi → the demo host, vite.config.ts) because neither store sends CORS
// headers, and every query is relative to the Pi's own clock (range selectors).
// The thresholds start at the newest game's starting values and follow the live
// game as soon as it reports. Without the proxy or the Pi: the slot instead.
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useIsSlideActive } from '@slidev/client'

// normalize: every value as a share of the game's death line at that moment (100 % = out).
const props = withDefaults(defineProps<{ window?: number; cards?: number; normalize?: boolean }>(), { window: 30, cards: 3, normalize: false })

type Pt = { t: number; v: number }
type Series = { metric: Record<string, string>; values?: [number, string][]; value?: [number, string] }
interface Player { serial: string; name: string; points: Pt[] }
interface Out { serial: string; t: number; until?: number }
interface Ev { serial: string; t: number; kind: 'warning' | 'shield' }
interface ShieldSpan { serial: string; from: number; to: number | null }
interface Decision { t: number; action: string; serial: string; name: string; why: string; backend: string }

// MEDIUM sensitivity at music 1.0×, used only until the stack reports a value.
const FALLBACK = { warning: 1.6, death: 1.8 }
const COLORS = ['#e8701a', '#3b82f6', '#16a34a', '#a855f7', '#0891b2', '#db2777', '#ca8a04', '#64748b']
const ICONS: Record<string, string> = {
  grant_shield: '🛡️', grant_group_shield: '🛡️', toughness_boost: '💪', adjust_player_sensitivity: '🎚', set_player_handicap: '⚖️',
  revive_player: '❤️', eliminate_player: '☠️', soft_penalty: '⚠️', adjust_music_tempo: '🎵', set_pacing_profile: '🎵', play_audio_cue: '🔊',
  controller_effect: '💡', send_controller_effect: '💡',
}
const icon = (a: string) => ICONS[a] ?? '🤖'

async function prom(query: string, signal: AbortSignal): Promise<Series[] | null> {
  try {
    const r = await fetch(`/pi/victoria-metrics/api/v1/query?${new URLSearchParams({ query, nocache: '1' })}`, { signal })
    if (!r.ok) return null
    const b = await r.json()
    return b.status === 'success' ? b.data.result : null
  } catch { return null }
}
const pts = (vals?: [number, string][]): Pt[] =>
  (vals ?? []).map(([ts, v]) => ({ t: Math.round(ts * 1000), v: Number(v) })).filter((p) => Number.isFinite(p.v))

/** A 3-sample median: drops a lone 10 Hz spike (the game's EMA never sees it), adds no lag. */
function median3(p: Pt[]): Pt[] {
  return p.map((q, i) => {
    const w = [p[i - 1]?.v, q.v, p[i + 1]?.v].filter((v): v is number => v !== undefined).sort((a, b) => a - b)
    return { t: q.t, v: w[Math.floor(w.length / 2)] }
  })
}

/**
 * Fewer points, same peaks: the 10 Hz reading thinned to the highest sample per
 * bucket, kept at that sample's own time (so the rumble dots stay on the peaks).
 */
const BUCKET_MS = 400
function thin(p: Pt[]): Pt[] {
  const out: Pt[] = []
  let cur: Pt | null = null
  let bucket = -1
  for (const q of p) {
    const b = Math.floor(q.t / BUCKET_MS)
    if (b !== bucket) { if (cur) out.push(cur); cur = q; bucket = b } else if (cur && q.v > cur.v) cur = q
  }
  if (cur) out.push(cur)
  return out
}

/**
 * The colour a controller's LED showed most in the window: its game colour. Flashes
 * are short, and off (0), white (the menu) and near-black are skipped.
 */
function ledColor(values?: [number, string][]): string | null {
  const count = new Map<number, number>()
  for (const [, raw] of values ?? []) {
    const c = Number(raw)
    if (!Number.isFinite(c) || c <= 0) continue
    const r = (c >> 16) & 255, g = (c >> 8) & 255, b = c & 255
    if (Math.max(r, g, b) < 60 || Math.min(r, g, b) > 200) continue
    count.set(c, (count.get(c) ?? 0) + 1)
  }
  let best: number | null = null
  for (const [c, n] of count) if (best === null || n > (count.get(best) ?? 0)) best = c
  if (best === null) return null
  // LED colours are made to glow, not to print: darken the light ones (bright green, yellow) to read on a slide.
  let r = (best >> 16) & 255, g = (best >> 8) & 255, b = best & 255
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  if (lum > 0.4) { const f = 0.4 / lum; r = Math.round(r * f); g = Math.round(g * f); b = Math.round(b * f) }
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`
}

/** Per-game series → one line; from its first sample on, a newer game replaces the older. */
function newestLine(series: Series[] | null): Pt[] {
  const all = (series ?? []).map((s) => pts(s.values)).filter((p) => p.length).sort((a, b) => a[0].t - b[0].t)
  let line: Pt[] = []
  for (const p of all) line = [...line.filter((q) => q.t < p[0].t), ...p]
  return line
}
/** The starting value of the newest game in a longer look-back: the "default" line. */
function startValue(series: Series[] | null): number | null {
  const all = (series ?? []).map((s) => pts(s.values)).filter((p) => p.length).sort((a, b) => a[0].t - b[0].t)
  return all.length ? all[all.length - 1][0].v : null
}

// --- state ---------------------------------------------------------------------
const players = ref<Player[]>([])
/** serial → the player's LED colour in the game, when known. */
const ledColors = ref<Map<string, string>>(new Map())
/** Serials that are in a game inside the window: only they get a line. */
const inGame = ref<Set<string>>(new Set())
const warnLine = ref<Pt[]>([])
const deathLine = ref<Pt[]>([])
const defaults = ref({ ...FALLBACK })
const outs = ref<Out[]>([])
const events = ref<Ev[]>([])
const shieldSpans = ref<ShieldSpan[]>([])
const tempo = ref<number | null>(null)
const decisions = ref<Decision[]>([])
const metricsOk = ref<boolean | null>(null)

async function readMetrics(signal: AbortSignal) {
  const W = props.window
  const [names, accel, warn, death, alive, warnings, shields, tmp, leds] = await Promise.all([
    prom('topk by (serial) (1, controller_info unless on(serial) controller_backend_info{backend="mock"})', signal),
    prom(`controller_accel_magnitude[${W}s]`, signal),
    prom(`game_effective_warning_threshold{game_kind=~"real|primary"}[${W}s]`, signal),
    prom(`game_effective_death_threshold{game_kind=~"real|primary"}[${W}s]`, signal),
    prom(`game_player_alive[${W}s]`, signal),
    prom(`game_player_warnings_total[${W}s]`, signal),
    prom(`game_player_shield_active[${W}s]`, signal),
    prom(`game_music_tempo{game_kind=~"real|primary"}[${W}s]`, signal),
    prom(`controller_color_hex[${W}s]`, signal),
  ])
  if (names === null || accel === null) { metricsOk.value = false; return }
  metricsOk.value = true
  const nameOf = new Map(names.map((s) => [s.metric.serial, s.metric.name || s.metric.serial]))
  const by = new Map<string, Player>()
  for (const s of accel) {
    const name = nameOf.get(s.metric.serial)
    if (!s.metric.serial || name === undefined) continue
    const prev = by.get(s.metric.serial)
    if (prev) prev.points = [...prev.points, ...pts(s.values)].sort((a, b) => a.t - b.t)
    else by.set(s.metric.serial, { serial: s.metric.serial, name, points: pts(s.values) })
  }
  players.value = [...by.values()].sort((a, b) => a.name.localeCompare(b.name))
  const lc = new Map<string, string>()
  for (const s of leds ?? []) { const c = ledColor(s.values); if (c && s.metric.serial) lc.set(s.metric.serial, c) }
  // Keep a colour once seen: between rounds the LEDs go dark.
  ledColors.value = new Map([...ledColors.value, ...lc])
  inGame.value = new Set((alive ?? []).filter((s) => (s.values ?? []).length > 0).map((s) => s.metric.serial))
  warnLine.value = newestLine(warn)
  deathLine.value = newestLine(death)

  const o: Out[] = []
  const aliveAt = new Map<string, number[]>()
  for (const s of alive ?? []) {
    const p = pts(s.values)
    const times = aliveAt.get(s.metric.serial) ?? []
    for (const q of p) if (q.v >= 1) times.push(q.t)
    aliveAt.set(s.metric.serial, times)
    for (let i = 1; i < p.length; i++) if (p[i - 1].v >= 1 && p[i].v < 1) o.push({ serial: s.metric.serial, t: p[i].t })
  }
  for (const x of o) {
    const back = (aliveAt.get(x.serial) ?? []).filter((t) => t > x.t)
    if (back.length) x.until = Math.min(...back)
  }
  outs.value = o

  const ev: Ev[] = []
  // The counter is exported once a second: pin each step to the player's peak in that second.
  const peak = (serial: string, from: number, to: number): number => {
    const ps = (by.get(serial)?.points ?? []).filter((q) => q.t > from && q.t <= to)
    return ps.length ? ps.reduce((a, b) => (b.v > a.v ? b : a)).t : to
  }
  for (const s of warnings ?? []) { const p = pts(s.values); for (let i = 1; i < p.length; i++) if (p[i].v > p[i - 1].v) ev.push({ serial: s.metric.serial, t: peak(s.metric.serial, p[i - 1].t, p[i].t), kind: 'warning' }) }
  const spans: ShieldSpan[] = []
  for (const s of shields ?? []) {
    const p = pts(s.values)
    let open: ShieldSpan | null = null
    for (let i = 0; i < p.length; i++) {
      const on = p[i].v >= 1
      if (on && !open) {
        open = { serial: s.metric.serial, from: p[i].t, to: null }
        if (i > 0) ev.push({ serial: s.metric.serial, t: p[i].t, kind: 'shield' })
      } else if (!on && open) { open.to = p[i].t; spans.push(open); open = null }
    }
    if (open) spans.push(open)
  }
  shieldSpans.value = spans
  events.value = ev
  const tl = newestLine(tmp)
  tempo.value = tl.length ? tl[tl.length - 1].v : null
}

async function readDefaults(signal: AbortSignal) {
  const [w, d] = await Promise.all([
    prom('game_effective_warning_threshold{game_kind=~"real|primary"}[30m]', signal),
    prom('game_effective_death_threshold{game_kind=~"real|primary"}[30m]', signal),
  ])
  defaults.value = { warning: startValue(w) ?? FALLBACK.warning, death: startValue(d) ?? FALLBACK.death }
}

type Attr = { key: string; value: Record<string, unknown> }
const attrs = (a?: Attr[]) => new Map((a ?? []).map((x) => [x.key, Object.values(x.value)[0]]))
async function readDecisions(signal: AbortSignal) {
  try {
    const q = new URLSearchParams({
      'query.serviceName': 'agent', 'query.operationName': 'invoke_agent joustmania-agent', 'query.searchDepth': '2',
      'query.startTimeMin': '1970-01-01T00:00:00Z', 'query.startTimeMax': '2100-01-01T00:00:00Z',
    })
    const r = await fetch(`/pi/jaeger/api/v3/traces?${q}`, { signal })
    if (!r.ok) return
    const b = await r.json()
    const spans = (b?.result?.resourceSpans ?? []).flatMap((rs: any) => (rs.scopeSpans ?? []).flatMap((ss: any) => ss.spans ?? []))
    const byId = new Map(spans.map((s: any) => [s.spanId, s]))
    const out: Decision[] = []
    for (const s of spans) {
      if (s.name !== 'agent.decision') continue
      const a = attrs(s.attributes)
      const action = String(a.get('decision.action') ?? '')
      if (!action || action === 'noop' || a.get('decision.blocked') === true || a.get('decision.applied') === false) continue
      if (a.get('game.kind') === 'shadow') continue
      const parent: any = byId.get(s.parentSpanId)
      const pa = parent ? attrs(parent.attributes) : new Map()
      out.push({
        t: Number(BigInt(s.startTimeUnixNano) / 1000000n),
        action,
        serial: String(a.get('player.serial') ?? ''),
        name: String(a.get('player.name') ?? ''),
        why: String(pa.get('decide.rationale') || a.get('decision.reason') || '').trim(),
        backend: String(pa.get('decide.backend') || a.get('decide.backend') || ''),
      })
    }
    decisions.value = out.sort((x, y) => x.t - y.t)
  } catch { /* keep the last ones */ }
}

const active = useIsSlideActive()
let timers: ReturnType<typeof setInterval>[] = []
let ctrl: AbortController | undefined
const stop = () => { timers.forEach(clearInterval); timers = []; ctrl?.abort() }
watch(active, (on) => {
  stop()
  if (!on) return
  ctrl = new AbortController()
  const sig = ctrl.signal
  void readDefaults(sig); void readMetrics(sig); void readDecisions(sig)
  timers = [
    setInterval(() => void readMetrics(sig), 1000),
    setInterval(() => void readDecisions(sig), 2000),
    setInterval(() => void readDefaults(sig), 15000),
  ]
}, { immediate: true })
onBeforeUnmount(stop)

// --- picture ---------------------------------------------------------------------
const VW = 1600, VH = 600, L = 60, R = 190, T = 20, B = 30
const PW = VW - L - R, PH = VH - T - B

function valueAt(p: Pt[], t: number): number | null {
  let v: number | null = null
  for (const q of p) { if (q.t > t) break; v = q.v }
  return v ?? (p.length ? p[0].v : null)
}

const view = computed(() => {
  const now = Math.max(0, ...players.value.flatMap((p) => p.points.slice(-1).map((q) => q.t)))
  const span = props.window * 1000
  const from = now - span
  const x = (t: number) => L + ((t - from) / span) * PW
  const inside = (t: number) => t >= from && t <= now
  // Only players in a game inside the window; a controller lying in the lobby draws nothing.
  const ps0 = players.value.filter((p) => inGame.value.has(p.serial)).map((p) => ({ ...p, points: thin(median3(p.points.filter((q) => inside(q.t)))) }))

  // Thresholds: the default from the window's left edge, the live values from their first sample, held to now.
  const thr = (line: Pt[], dflt: number): Pt[] => {
    const live = line.filter((q) => inside(q.t))
    const before = line.filter((q) => q.t < from)
    const start = before.length ? before[before.length - 1].v : dflt
    const first = live.length ? live[0].t : now
    const out: Pt[] = [{ t: from, v: start }, { t: first, v: start }, ...live]
    out.push({ t: now, v: out[out.length - 1].v })
    return out
  }
  const warnG = thr(warnLine.value, defaults.value.warning)
  const deathG = thr(deathLine.value, defaults.value.death)
  const deathAt = (t: number) => valueAt(deathG, t) ?? defaults.value.death

  // Raw values (lone spikes already dropped); on normalize, a share of the death line at that moment.
  const ps = ps0.map((p) => ({ ...p, points: p.points.map((q) => ({ t: q.t, v: props.normalize ? (q.v / deathAt(q.t)) * 100 : q.v })) }))
  const warn = props.normalize ? warnG.map((q) => ({ t: q.t, v: (q.v / deathAt(q.t)) * 100 })) : warnG
  const death = props.normalize ? deathG.map((q) => ({ t: q.t, v: 100 })) : deathG

  const unit = props.normalize ? '%' : 'g'
  const step = props.normalize ? 25 : 1
  let top = props.normalize ? 125 : 3
  for (const p of ps) for (const q of p.points) top = Math.max(top, q.v * 1.05)
  for (const q of death) top = Math.max(top, q.v * 1.1)
  top = props.normalize ? Math.min(Math.ceil(top / step) * step, 200) : Math.min(Math.ceil(top * 2) / 2, 8)
  const y = (v: number) => T + (1 - Math.min(v, top) / top) * PH
  const poly = (p: Pt[]) => p.map((q) => `${x(q.t).toFixed(1)},${y(q.v).toFixed(1)}`).join(' ')

  const lines: { d: string; color: string }[] = []
  const labels: { y: number; name: string; color: string; out: boolean }[] = []
  ps.forEach((p, i) => {
    if (!p.points.length) return
    const color = ledColors.value.get(p.serial) ?? COLORS[i % COLORS.length]
    const mine = outs.value.filter((o) => o.serial === p.serial)
    const dead = (t: number) => mine.some((o) => t > o.t && (o.until === undefined || t < o.until))
    let seg: Pt[] = []
    const segs: Pt[][] = []
    for (const q of p.points) { if (dead(q.t)) { if (seg.length) segs.push(seg); seg = [] } else seg.push(q) }
    if (seg.length) segs.push(seg)
    for (const s of segs) if (s.length > 1) lines.push({ d: poly(s), color })
    const last = segs.length ? segs[segs.length - 1] : []
    const isOut = !last.length || last[last.length - 1].t < p.points[p.points.length - 1].t
    labels.push({ y: y((last.length ? last[last.length - 1] : p.points[p.points.length - 1]).v), name: p.name, color, out: isOut })
  })
  // Spread the labels so no two overlap.
  const order = labels.map((l, i) => ({ y: l.y, i })).sort((a, b) => a.y - b.y)
  let prev = -Infinity
  for (const o of order) { const yy = Math.max(o.y, prev + 30, T + 12); labels[o.i].y = yy; prev = yy }

  const by = new Map(ps.map((p) => [p.serial, p]))
  const colorOf = new Map(ps.map((p, i) => [p.serial, ledColors.value.get(p.serial) ?? COLORS[i % COLORS.length]]))
  const at = (serial: string, t: number) => { const p = by.get(serial); const v = p ? valueAt(p.points, t) : null; return v === null ? null : { cx: x(t), cy: y(v) } }
  const outMarks = outs.value.filter((o) => inside(o.t)).map((o) => at(o.serial, o.t)).filter(Boolean)
  const evMarks = events.value.filter((e) => inside(e.t)).map((e) => ({ kind: e.kind, p: at(e.serial, e.t) })).filter((e) => e.p)
  // A shield is a band along the player's line for as long as it is on.
  const bands = shieldSpans.value.flatMap((sp) => {
    const p = by.get(sp.serial)
    if (!p) return []
    const to = sp.to ?? now
    const seg = p.points.filter((q) => q.t >= sp.from && q.t <= to)
    return seg.length > 1 ? [{ d: poly(seg), color: colorOf.get(sp.serial) ?? '#3b82f6' }] : []
  })
  const acts = decisions.value.filter((d) => inside(d.t)).map((d) => ({ icon: icon(d.action), p: d.serial ? at(d.serial, d.t) : null, x: x(d.t) }))

  const feed = [
    ...outs.value.filter((o) => inside(o.t)).map((o) => ({ t: o.t, serial: o.serial, icon: '✕', what: 'out' })),
    ...events.value.filter((e) => inside(e.t)).map((e) => ({ t: e.t, serial: e.serial, icon: e.kind === 'warning' ? '⚠️' : '🛡️', what: e.kind === 'warning' ? 'too fast' : 'shield on' })),
  ].filter((f) => by.has(f.serial)).sort((a, b) => b.t - a.t).slice(0, 4)
    .map((f) => ({ ...f, name: by.get(f.serial)!.name, color: colorOf.get(f.serial)!, ago: Math.max(0, Math.round((now - f.t) / 1000)) }))

  const cards = decisions.value.filter((d) => inside(d.t)).slice(-props.cards).reverse()
    .map((d) => ({ ...d, who: d.name || by.get(d.serial)?.name || (d.serial ? d.serial : 'everyone'), ago: Math.max(0, Math.round((now - d.t) / 1000)) }))

  const grid = Array.from({ length: Math.floor(top / step) }, (_, i) => ({ g: `${(i + 1) * step} ${unit}`, y: y((i + 1) * step) }))
  return { warn: poly(warn), death: poly(death), bands, lines, labels, outMarks, evMarks, acts, feed, cards, grid, empty: ps.every((p) => !p.points.length) }
})
const label = (a: string) => a.replace(/_/g, ' ')
const clip = (t: string, n: number) => (t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`)
</script>

<template>
  <div v-if="metricsOk !== false" class="stage-live">
    <div class="top">
      <span class="chip live">● live</span>
      <span v-if="tempo !== null" class="chip">🎵 {{ tempo.toFixed(2) }}×</span>
      <span class="feed">
        <span v-for="f in view.feed" :key="f.serial + f.t + f.what" class="ev" :style="{ borderLeftColor: f.color }">
          {{ f.icon }} <b>{{ f.name }}</b> {{ f.what }} <span class="ago">{{ f.ago < 2 ? 'now' : `${f.ago} s` }}</span>
        </span>
      </span>
      <span class="legend"><i class="k death" />out <i class="k warn" />rumble <i class="k dot" />too fast <i class="k band" />shield <i class="k act" />agent</span>
    </div>
    <svg class="chart" :viewBox="`0 0 ${VW} ${VH}`" preserveAspectRatio="none" role="img" aria-label="Acceleration per player">
      <g v-for="g in view.grid" :key="g.g">
        <line class="grid" :x1="L" :x2="VW - R" :y1="g.y" :y2="g.y" />
        <text class="tick" :x="L - 10" :y="g.y + 6" text-anchor="end">{{ g.g }}</text>
      </g>
      <polyline class="thr warn" :points="view.warn" />
      <polyline class="thr death" :points="view.death" />
      <polyline v-for="(b, i) in view.bands" :key="'b' + i" class="band" :points="b.d" :stroke="b.color" />
      <polyline v-for="(l, i) in view.lines" :key="'l' + i" class="line" :points="l.d" :stroke="l.color" />
      <template v-for="(e, i) in view.evMarks" :key="'e' + i">
        <circle v-if="e.kind === 'warning'" class="warned" :cx="e.p!.cx" :cy="e.p!.cy" r="7" />
        <g v-else class="shield"><circle :cx="e.p!.cx" :cy="e.p!.cy" r="11" /><text :x="e.p!.cx" :y="e.p!.cy - 18" text-anchor="middle">🛡️</text></g>
      </template>
      <g v-for="(o, i) in view.outMarks" :key="'o' + i" class="out"><circle :cx="o!.cx" :cy="o!.cy" r="11" /><text :x="o!.cx" :y="o!.cy - 18" text-anchor="middle">out</text></g>
      <template v-for="(a, i) in view.acts" :key="'a' + i">
        <g v-if="a.p" class="act"><circle :cx="a.p.cx" :cy="a.p.cy" r="13" /><text :x="a.p.cx" :y="a.p.cy - 22" text-anchor="middle">{{ a.icon }}</text></g>
        <g v-else class="act wide"><line :x1="a.x" :x2="a.x" :y1="T" :y2="VH - B" /><text :x="a.x" :y="T + 26" text-anchor="middle">{{ a.icon }}</text></g>
      </template>
      <text v-for="l in view.labels" :key="l.name" class="name" :class="{ gone: l.out }" :x="VW - R + 14" :y="l.y + 8" :fill="l.color">{{ l.out ? '✕ ' : '' }}{{ l.name }}</text>
      <text v-if="view.empty" class="empty" :x="L + PW / 2" :y="T + PH / 2" text-anchor="middle">{{ metricsOk === null ? 'Connecting…' : 'Waiting for a game…' }}</text>
    </svg>
    <div v-if="props.cards > 0" class="cards">
      <div v-for="c in view.cards" :key="c.t + c.action" class="card">
        <div class="head">{{ icon(c.action) }} {{ label(c.action) }} <span class="dim">→</span> {{ c.who }}</div>
        <div v-if="c.why" class="why">“{{ clip(c.why, 120) }}”</div>
        <div class="meta">{{ c.backend }} · {{ c.ago < 2 ? 'now' : `${c.ago} s ago` }}</div>
      </div>
      <div v-if="!view.cards.length" class="card empty-card">No agent action yet.</div>
    </div>
  </div>
  <slot v-else />
</template>

<style scoped>
.stage-live { height: 100%; display: flex; flex-direction: column; gap: 6px; padding: 10px 16px; box-sizing: border-box; font-size: 13px; }
.top { display: flex; align-items: center; gap: 8px; min-height: 26px; }
.chip { padding: 1px 8px; border-radius: 999px; font-weight: 600; background: rgba(128, 128, 128, 0.18); white-space: nowrap; }
.chip.live { background: rgba(220, 38, 38, 0.85); color: #fff; }
.feed { display: flex; gap: 6px; overflow: hidden; flex: 1 1 auto; }
.ev { white-space: nowrap; padding: 1px 8px; border-radius: 6px; background: rgba(128, 128, 128, 0.12); border-left: 4px solid; }
.ago { opacity: 0.6; font-size: 11px; margin-left: 2px; }
.legend { margin-left: auto; opacity: 0.75; white-space: nowrap; display: flex; align-items: center; gap: 4px; font-size: 12px; }
.k { display: inline-block; width: 18px; height: 0; border-top: 2px dashed; margin-left: 6px; }
.k.death { border-color: #dc2626; }
.k.warn { border-color: #d4a017; }
.k.dot { width: 8px; height: 8px; border: 0; border-radius: 50%; background: #d4a017; }
.k.band { width: 16px; height: 8px; border: 0; border-radius: 4px; background: rgba(128, 128, 128, 0.35); }
.k.act { width: 9px; height: 9px; border: 0; border-radius: 50%; background: #16a34a; }
.chart { flex: 1 1 auto; min-height: 0; width: 100%; }
.grid { stroke: rgba(128, 128, 128, 0.25); stroke-width: 1; }
.tick { fill: currentColor; opacity: 0.6; font-size: 18px; }
.line { fill: none; stroke-width: 3; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.thr { fill: none; stroke-width: 2.5; stroke-dasharray: 12 8; vector-effect: non-scaling-stroke; }
.thr.warn { stroke: #d4a017; }
.thr.death { stroke: #dc2626; }
.warned { fill: #d4a017; stroke: var(--slidev-theme-background, #fff); stroke-width: 2; }
.shield circle { fill: #3b82f6; }
.band { fill: none; stroke-opacity: 0.3; stroke-width: 18; stroke-linejoin: round; stroke-linecap: round; vector-effect: non-scaling-stroke; }
.shield text, .act text { font-size: 26px; }
.out circle { fill: #dc2626; }
.out text { fill: #dc2626; font-size: 20px; font-weight: 700; }
.act circle { fill: #16a34a; }
.act.wide line { stroke: #16a34a; stroke-width: 2; stroke-dasharray: 6 6; }
.name { font-size: 24px; font-weight: 700; }
.name.gone { opacity: 0.45; }
.empty { fill: currentColor; opacity: 0.6; font-size: 34px; }
.cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; min-height: 64px; }
.card { border: 1px solid rgba(128, 128, 128, 0.3); border-left: 5px solid #16a34a; border-radius: 8px; padding: 5px 8px; display: flex; flex-direction: column; gap: 2px; }
.card .head { font-weight: 700; }
.card .why { font-style: italic; opacity: 0.85; font-size: 12px; }
.card .meta { margin-top: auto; opacity: 0.6; font-size: 11px; }
.dim { opacity: 0.6; }
.empty-card { grid-column: 1 / -1; border-left-color: rgba(128, 128, 128, 0.3); opacity: 0.6; justify-content: center; }
</style>
