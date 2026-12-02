<script setup lang="ts">
// The newest real game, read back from its one trace on the Pi: the retro of
// agent.llm.retro plus the game's facts (players, the agent's decides). Reads the
// Pi's Jaeger through the deck's dev-server proxy (/pi → the demo host, see
// vite.config.ts): Jaeger sends no CORS headers. No proxy (a static build) or no
// game: the slot, the quoted 18 Nov card, is shown instead.
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useIsSlideActive } from '@slidev/client'

type Attr = { key: string; value: Record<string, unknown> }
type OSpan = {
  traceId: string; spanId: string; name: string
  startTimeUnixNano: string; endTimeUnixNano: string
  attributes?: Attr[]; events?: { name: string; timeUnixNano: string; attributes?: Attr[] }[]
}

interface Player { name: string; serial: string; color: string; warnings: number; outAt: number | null; winner: boolean }
interface Recap {
  mode: string; durationS: number; players: Player[]
  asked: number; acted: number; blocked: number; latencyMs: number | null; backend: string; tokens: number
  goal: number | null; spans: number
  /** Seconds since the game started: outs, the agent's acts (applied or blocked), tempo changes. */
  timeline: { at: number; kind: 'out' | 'act' | 'blocked' | 'tempo'; label: string; color: string }[]
  retro: null | { model: string; latencyS: number | null; assessment: string; focus: string; suggestions: { type: string; emphasis: string; reason: string }[] }
}

const POLL_MS = 3000
const val = (v: Record<string, unknown> | undefined): unknown => (v ? Object.values(v)[0] : undefined)
const attrs = (a?: Attr[]): Map<string, unknown> => new Map((a ?? []).map((x) => [x.key, val(x.value)]))
const str = (m: Map<string, unknown>, k: string): string => (m.get(k) == null ? '' : String(m.get(k)))
const num = (m: Map<string, unknown>, k: string): number | null => {
  const n = Number(m.get(k))
  return m.get(k) == null || m.get(k) === '' || !Number.isFinite(n) ? null : n
}
const ns = (x: string): number => Number(BigInt(x) / 1000n) / 1e6 // ns → s

function recapOf(spans: OSpan[]): Recap | null {
  const summary = spans.find((s) => s.name === 'agent.game.summary' && str(attrs(s.attributes), 'game.kind') !== 'shadow')
  if (!summary) return null
  const st = attrs(summary.attributes)
  const gameId = str(st, 'game.id')
  const ofGame = (s: OSpan) => { const id = str(attrs(s.attributes), 'game.id'); return id === '' || id === gameId }
  const cycle = spans.find((s) => s.name === 'game.cycle')
  const t0 = cycle ? ns(cycle.startTimeUnixNano) : Math.min(...spans.map((s) => ns(s.startTimeUnixNano)))

  let mode = ''
  const players: Player[] = []
  for (const s of spans) {
    if (!s.name.startsWith('player: ') || !ofGame(s)) continue
    const a = attrs(s.attributes)
    mode ||= str(a, 'game.mode')
    const p: Player = { name: s.name.slice(8), serial: str(a, 'player.serial'), color: str(a, 'player.color').replace(/[()\s]/g, ''), warnings: 0, outAt: null, winner: false }
    for (const e of s.events ?? []) {
      if (e.name === 'death_warning') p.warnings++
      else if (e.name === 'player_death' && p.outAt === null) p.outAt = ns(e.timeUnixNano) - t0
      else if (e.name === 'victory') p.winner = true
    }
    players.push(p)
  }
  players.sort((a, b) => Number(b.winner) - Number(a.winner) || (b.outAt ?? 1e9) - (a.outAt ?? 1e9))

  const decides = spans.filter((s) => s.name.startsWith('invoke_agent') && ofGame(s)).map((s) => attrs(s.attributes))
  const lat = decides.map((a) => num(a, 'decide.latency_ms')).filter((v): v is number => v !== null).sort((a, b) => a - b)
  const decisionSpans = spans.filter((s) => s.name === 'agent.decision' && ofGame(s))
    .filter((s) => { const a = attrs(s.attributes); return str(a, 'decision.action') && str(a, 'decision.action') !== 'noop' })
  const decisions = decisionSpans.map((s) => attrs(s.attributes))
  const timeline: Recap['timeline'] = []
  for (const p of players) if (p.outAt !== null) timeline.push({ at: p.outAt, kind: 'out', label: `${p.name} out`, color: p.color ? `rgb(${p.color})` : '#dc2626' })
  for (const s of decisionSpans) {
    const a = attrs(s.attributes)
    const blocked = a.get('decision.blocked') === true
    if (!blocked && a.get('decision.applied') === false) continue
    timeline.push({ at: ns(s.startTimeUnixNano) - t0, kind: blocked ? 'blocked' : 'act', label: `${str(a, 'decision.action').replace(/_/g, ' ')}${str(a, 'player.name') ? ` → ${str(a, 'player.name')}` : ''}${blocked ? ' (blocked)' : ''}`, color: '' })
  }
  for (const s of spans) {
    if (s.name !== 'game.music.tempo_change') continue
    const a = attrs(s.attributes)
    timeline.push({ at: ns(s.startTimeUnixNano) - t0, kind: 'tempo', label: `tempo ${num(a, 'old_tempo') ?? 1}× → ${num(a, 'new_tempo') ?? 1}×`, color: '' })
  }
  timeline.sort((x, y) => x.at - y.at)

  // The retro names players by controller serial: show their names instead.
  const named = (t: string) => players.reduce((acc, p) => (p.serial ? acc.split(p.serial).join(p.name) : acc), t)
  const retroSpan = spans.find((s) => s.name === 'agent.llm.retro' && ofGame(s))
  const rt = retroSpan ? attrs(retroSpan.attributes) : null
  return {
    mode,
    durationS: (rt && num(rt, 'game.duration_seconds')) ?? (cycle ? ns(cycle.endTimeUnixNano) - t0 : 0),
    players,
    asked: decides.length,
    acted: decisions.filter((a) => a.get('decision.applied') === true && a.get('decision.blocked') !== true).length,
    blocked: decisions.filter((a) => a.get('decision.blocked') === true).length,
    latencyMs: lat.length ? lat[Math.floor(lat.length / 2)] : null,
    backend: str(st, 'summary.decide.backend'),
    tokens: decides.reduce((n, a) => n + (num(a, 'gen_ai.usage.input_tokens') ?? 0) + (num(a, 'gen_ai.usage.output_tokens') ?? 0), 0),
    goal: num(st, 'summary.goal.attainment'),
    spans: spans.length,
    timeline,
    retro: rt && retroSpan ? {
      model: str(rt, 'inference.used') === 'claude' ? 'Claude' : str(rt, 'inference.used'),
      latencyS: num(rt, 'llm.retro.latency_ms') === null ? null : (num(rt, 'llm.retro.latency_ms') as number) / 1000,
      assessment: named(str(rt, 'llm.retro.session_assessment')),
      focus: str(rt, 'llm.retro.session_focus'),
      suggestions: (retroSpan.events ?? []).filter((e) => e.name === 'retro.suggestion').map((e) => {
        const a = attrs(e.attributes)
        return { type: str(a, 'intervention_type'), emphasis: str(a, 'emphasis'), reason: named(str(a, 'reason')) }
      }),
    } : null,
  }
}

async function readNewest(signal: AbortSignal): Promise<Recap | null> {
  const q = new URLSearchParams({
    'query.serviceName': 'agent', 'query.operationName': 'agent.game.summary', 'query.searchDepth': '4',
    'query.startTimeMin': '1970-01-01T00:00:00Z', 'query.startTimeMax': '2100-01-01T00:00:00Z',
  })
  const res = await fetch(`/pi/jaeger/api/v3/traces?${q}`, { signal, headers: { Accept: 'application/json' } })
  if (!res.ok) return null
  const body = await res.json()
  const byTrace = new Map<string, OSpan[]>()
  for (const rs of body?.result?.resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) for (const s of ss.spans ?? []) {
    byTrace.set(s.traceId, [...(byTrace.get(s.traceId) ?? []), s])
  }
  let best: { r: Recap; t: number } | null = null
  for (const spans of byTrace.values()) {
    const sum = spans.find((s) => s.name === 'agent.game.summary' && str(attrs(s.attributes), 'game.kind') !== 'shadow')
    if (!sum) continue
    const t = ns(sum.startTimeUnixNano)
    if (best && best.t >= t) continue
    const r = recapOf(spans)
    if (r) best = { r, t }
  }
  return best?.r ?? null
}

const recap = ref<Recap | null>(null)
const active = useIsSlideActive()
let timer: ReturnType<typeof setInterval> | undefined
let ctrl: AbortController | undefined
const poll = async () => {
  ctrl?.abort()
  ctrl = new AbortController()
  try { recap.value = (await readNewest(ctrl.signal)) ?? recap.value } catch { /* keep the last one */ }
}
watch(active, (on) => {
  clearInterval(timer)
  if (on) { void poll(); timer = setInterval(() => void poll(), POLL_MS) }
}, { immediate: true })
onBeforeUnmount(() => { clearInterval(timer); ctrl?.abort() })

// LED colours glow; on a slide the light ones need darkening to read.
function darken(css: string): string {
  const m = css.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/)
  if (!m) return css
  let [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  if (lum > 0.4) { const f = 0.4 / lum; r = Math.round(r * f); g = Math.round(g * f); b = Math.round(b * f) }
  return `rgb(${r}, ${g}, ${b})`
}
const clip = (t: string, n: number) => (t.length <= n ? t : `${t.slice(0, n - 1).trimEnd()}…`)
const label = (t: string) => t.replace(/_/g, ' ')
const arrow = (e: string) => (e.includes('down') ? '↓' : '↑')
const secs = (s: number) => (s < 10 ? s.toFixed(1) : String(Math.round(s)))
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n))
const facts = computed(() => {
  const r = recap.value
  if (!r) return ''
  return `${r.asked}× asked · ${r.acted} acted · ${r.blocked} blocked${r.latencyMs === null ? '' : ` · ${r.backend || 'decide'} ${Math.round(r.latencyMs)} ms`}${r.tokens ? ` · ${k(r.tokens)} tokens` : ''}`
})
</script>

<template>
  <div v-if="recap" class="retro-card live-retro">
    <div class="kicker">
      the game you just saw · {{ recap.mode || 'game' }} · {{ secs(recap.durationS) }} s
      <span v-if="recap.goal !== null"> · goal {{ Math.round(recap.goal * 100) }} %</span>
      · {{ recap.spans }} spans, one trace
    </div>

    <div class="players">
      <div v-for="p in recap.players" :key="p.name" class="player" :class="{ out: p.outAt !== null && !p.winner }">
        <span class="dot" :style="p.color ? { background: darken(`rgb(${p.color})`) } : {}" />
        <span class="name">{{ p.name }}</span>
        <span class="warn-n">⚠️ {{ p.warnings }}</span>
        <span class="end">{{ p.winner ? '🏆' : p.outAt !== null ? `✕ ${secs(p.outAt)} s` : '' }}</span>
      </div>
    </div>
    <div class="agent">🤖 {{ facts }}</div>

    <svg class="timeline" viewBox="0 0 400 34" preserveAspectRatio="none" role="img" aria-label="The game's events over time">
      <line x1="4" x2="396" y1="17" y2="17" class="axis" />
      <text x="4" y="33" class="tl-tick">0 s</text>
      <text x="396" y="33" class="tl-tick" text-anchor="end">{{ secs(recap.durationS) }} s</text>
      <g v-for="(e, i) in recap.timeline" :key="i" :transform="`translate(${4 + (Math.min(e.at, recap.durationS) / Math.max(recap.durationS, 1)) * 392}, 17)`">
        <title>{{ secs(e.at) }} s · {{ e.label }}</title>
        <text v-if="e.kind === 'out'" class="tl-out" :fill="darken(e.color)" text-anchor="middle" y="5">✕</text>
        <circle v-else-if="e.kind === 'act'" r="5" class="tl-act" />
        <circle v-else-if="e.kind === 'blocked'" r="4" class="tl-blocked" />
        <text v-else class="tl-tempo" text-anchor="middle" y="-5">🎵</text>
      </g>
    </svg>

    <template v-if="recap.retro">
      <div class="kicker">agent.llm.retro · {{ recap.retro.model }}<span v-if="recap.retro.latencyS !== null"> · {{ recap.retro.latencyS.toFixed(1) }} s</span></div>
      <div class="assess">"{{ clip(recap.retro.assessment, 150) }}"</div>
      <div v-if="recap.retro.focus" class="focus"><code>session_focus</code> {{ recap.retro.focus }}</div>
      <div v-for="s in recap.retro.suggestions.slice(0, 1)" :key="s.type + s.reason" class="sugg">
        <code>{{ s.type }}</code> {{ arrow(s.emphasis) }} <span>"{{ clip(s.reason, 90) }}"</span>
      </div>
    </template>
    <div v-else class="assess waiting">Claude is still reading the game…</div>
  </div>
  <slot v-else />
</template>

<style scoped>
.live-retro { gap: 0.3rem; font-size: 0.8rem; padding: 0.7rem 1rem; }
.live-retro .sugg span { font-size: 0.75rem; }
.players { display: flex; flex-direction: column; gap: 0.15rem; }
.player { display: grid; grid-template-columns: 0.8rem 1fr auto 4.2rem; align-items: center; gap: 0.5rem; }
.player.out { opacity: 0.6; }
.dot { width: 0.65rem; height: 0.65rem; border-radius: 50%; background: currentColor; }
.name { font-weight: 600; }
.warn-n { opacity: 0.8; font-size: 0.8rem; }
.end { text-align: right; font-weight: 600; }
.agent { opacity: 0.85; font-size: 0.8rem; border-top: 1px solid rgba(128, 128, 128, 0.3); padding-top: 0.35rem; }
.waiting { opacity: 0.6; }
.timeline { width: 100%; height: 2.1rem; overflow: visible; }
.axis { stroke: rgba(128, 128, 128, 0.5); stroke-width: 1.5; }
.tl-tick { font-size: 8px; fill: currentColor; opacity: 0.55; }
.tl-out { font-size: 15px; font-weight: 800; }
.tl-act { fill: #16a34a; }
.tl-blocked { fill: none; stroke: rgba(128, 128, 128, 0.9); stroke-width: 1.5; }
.tl-tempo { font-size: 11px; }
</style>
