import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { type Job, type Weather } from '../../../shared/api/client'
import { AllDone } from './AllDone'
import { CvatExportDialog } from './CvatExportDialog'
import { stampCall } from './stampCall'
import { LabelEditor } from './LabelEditor'
import { RegenerateMenu } from './RegenerateMenu'
import { RegenSteps } from './RegenSteps'
import { ShowSwitch, type Show } from './ShowSwitch'
import {
  autoDecision,
  currentLabels,
  exportReview,
  inQueue,
  labelsEqual,
  queueOrder,
  reviewStats,
  startLabels,
  type HumanDecision,
  type ReviewItem,
} from '../model/review'
import { useReviewQueue, type ReviewQueue } from '../model/reviewQueue'
import { pickWeather, type Pick as RegenPick } from '../model/regenerate'
import { failureText, runGeneration } from '../../../shared/api/run'
import { stem } from '../../../shared/lib/export'
import { createRunTiming, type RunTiming } from '../../../shared/lib/runTiming'
import '../review.css'
import { ArrowButton } from '../../../shared/ui/arrow/ArrowButton'
import type { Toasts } from '../../../shared/ui/toast/toasts'
import { DriftingClouds, Mascot } from '../../../shared/ui/mascot/Mascot'
import { checkNote } from '../../../shared/lib/checkNote'
import { CheckLine, DecisionBadge } from '../../../shared/ui/labels/LabelCheck'
import { HoverTip, InfoIcon } from '../../../shared/ui/tip/HoverTip'
import { BackIcon, DownloadIcon, RerollIcon, TickIcon, TrashIcon } from '../../../shared/ui/icons/icons'
import '../../../shared/ui/download/download.css'
import { prefersMotion } from '../../../shared/ui/motion/prefersMotion'

// what the list shows: the images still to do, those with one call, or all of them
type Filter = 'todo' | HumanDecision | 'all'
const LIST_TITLE: Record<Filter, string> = {
  todo: 'To go',
  keep: 'Kept',
  fixed: 'Fixed',
  dump: 'Dumped',
  all: 'All',
}

const AUTO_LABEL = { pass: 'Pass', review: 'Review', reject: 'Reject' } as const
const MINE_LABEL: Record<HumanDecision, string> = { keep: 'Kept', fixed: 'Fixed', dump: 'Dumped' }
const FLICK_MS = 700
// The original photo as a data URL (read once per item).
function useSourceUrl(item: ReviewItem | null) {
  const [url, setUrl] = useState<{ id: string; url: string } | null>(null)
  const source = item?.source
  const id = item?.id
  useEffect(() => {
    if (!source || !id) return
    let alive = true
    const reader = new FileReader()
    reader.onload = () => alive && setUrl({ id, url: String(reader.result) })
    reader.readAsDataURL(source)
    return () => {
      alive = false
      reader.abort()
    }
  }, [source, id])
  return url && url.id === id ? url.url : null
}

function AutoBadge({ item }: { item: ReviewItem }) {
  const a = autoDecision(item)
  return a ? (
    <span className={`badge ${a}`}>{AUTO_LABEL[a]}</span>
  ) : (
    <span className="status-pill">Not checked</span>
  )
}

// What the check says about the image, next to its name; `tried`: how that compares with the
// image a regenerate replaced.
function CheckSays({ item, tried }: { item: ReviewItem; tried?: string }) {
  const v = item.result.verification
  return (
    <section className="review-check" aria-label="Label check">
      {v ? (
        <>
          <DecisionBadge decision={v.decision} />
          <CheckLine v={v} />
        </>
      ) : (
        <span className="muted small">{item.result.verification_error ?? 'Not checked'}</span>
      )}
      <span className="tried-note" role="status">
        {tried && `· ${tried}`}
      </span>
    </section>
  )
}

// Images the check passed, out of the queue until asked for.
function PassedWaiting({ n, onShow }: { n: number; onShow: () => void }) {
  return (
    <p className="muted small">
      {n === 1 ? '1 passed image waits' : `${n} passed images wait`} ·{' '}
      <button type="button" className="link-button" onClick={onShow}>
        Review them too
      </button>
    </p>
  )
}

// One row's picture, name and call (or the check's badge)
// A call; the one already made on the image says so, in its colour with a tick;
// pressed again, it is taken back.
const CALL_BUTTON: Record<HumanDecision, { ask: string; done: string; key: string }> = {
  keep: { ask: 'Keep as is', done: 'Kept as is', key: 'K' },
  fixed: { ask: 'Keep my fixes', done: 'Kept my fixes', key: 'F' },
  dump: { ask: 'Dump', done: 'Dumped', key: 'D' },
}

function CallButton({
  call,
  made,
  main = false,
  ...rest
}: {
  call: HumanDecision
  made: HumanDecision | null
  main?: boolean // the orange one
  disabled: boolean
  title?: string
  onClick: () => void
}) {
  const { ask, done, key } = CALL_BUTTON[call]
  if (made === call) {
    return (
      <button type="button" aria-pressed="true" className={`secondary called ${call}`} {...rest} title="Press again to take it back">
        <TickIcon /> {done}
      </button>
    )
  }
  const look = call === 'dump' ? 'secondary danger' : main && !made ? 'primary' : 'secondary'
  return (
    <button type="button" aria-pressed="false" className={look} {...rest}>
      {ask} <kbd>{key}</kbd>
    </button>
  )
}

// One step back, with a small picture of where it goes.
function BackButton({ image, title, onClick, children }: { image: string; title: string; onClick: () => void; children: string }) {
  return (
    <span className="undo-call">
      <button type="button" className="secondary back" title={title} aria-label={title} onClick={onClick}>
        <img src={`data:image/jpeg;base64,${image}`} alt="" />
        <BackIcon /> {children}
      </button>
    </span>
  )
}

function RowBody({ item }: { item: ReviewItem }) {
  const v = item.result.verification
  const asked = `${item.weatherName} · seed ${item.weather.seed}`
  return (
    <>
      <img src={`data:image/jpeg;base64,${item.result.image}`} alt="" />
      <span className="review-row-name" title={`${stem(item.sourceName)} · ${asked}`}>
        <RowName name={stem(item.sourceName)} />
        <small className={v?.objects.some((o) => !o.kept) ? 'bad' : undefined}>{v ? checkNote(v) : asked}</small>
      </span>
      {item.decision ? (
        <small className={`mine ${item.decision}`}>{MINE_LABEL[item.decision]}</small>
      ) : (
        <AutoBadge item={item} />
      )}
    </>
  )
}

// A BDD name like b2a99ee3-5abca703: the first part, which tells images apart, stands out
function RowName({ name }: { name: string }) {
  const cut = name.indexOf('-')
  return cut > 0 ? (
    <b>
      {name.slice(0, cut)}
      <span className="row-rest">{name.slice(cut)}</span>
    </b>
  ) : (
    <b>{name}</b>
  )
}

// the empty list shows the calls to come: what each means and its key
const CALLS: { name: string; when: string; keyCap: string; tone: string; icon: ReactNode }[] = [
  { name: 'Keep as is', when: 'looks right', keyCap: 'K', tone: 'keep', icon: <TickIcon /> },
  { name: 'Keep my fixes', when: 'after you move a box', keyCap: 'F', tone: 'fixed', icon: <BoxIcon /> },
  { name: 'Regenerate', when: 'try another picture', keyCap: 'R', tone: 'again', icon: <RerollIcon /> },
  { name: 'Dump', when: 'not usable', keyCap: 'D', tone: 'dump', icon: <TrashIcon /> },
]

function BoxIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <rect x="4" y="6" width="16" height="12" rx="1.5" strokeDasharray="4 3" />
    </svg>
  )
}

function FourCalls() {
  return (
    <ul className="review-list call-list">
      {CALLS.map((c, k) => (
        <li key={c.keyCap} style={{ '--turn': k } as CSSProperties}>
          <span className={`call-tile ${c.tone}`}>{c.icon}</span>
          <span className="review-row-name">
            <b>{c.name}</b>
            <small>{c.when}</small>
          </span>
          <kbd>{c.keyCap}</kbd>
        </li>
      ))}
    </ul>
  )
}

const KEYS: [string[], string][] = [
  [['K'], 'Keep as is'],
  [['F'], 'Keep fixes'],
  [['R'], 'Regenerate'],
  [['D'], 'Dump'],
  [['←', '→'], 'Prev / next'],
  [['Space'], 'Hold: original'],
  [['B'], 'Draw box'],
  [['V'], 'Select'],
  [['Del'], 'Delete box'],
  [['Ctrl', 'Z'], 'Undo'],
  [['H'], 'Hide labels'],
  [['Z'], 'Box zoom'],
  [['+', '−'], 'Zoom'],
  [['0'], 'Fit'],
  [['Scroll'], 'Zoom'],
  [['Drag'], 'Move'],
]
const KEYS_OPEN = 'weathergen.review.keys'

// The keyboard shortcuts, folded away until wanted; open or closed is remembered.
function Shortcuts() {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(KEYS_OPEN) === '1'
    } catch {
      return false
    }
  })
  return (
    <details
      className="card keys-card smooth"
      open={open}
      onToggle={(e) => {
        const now = e.currentTarget.open
        setOpen(now)
        try {
          localStorage.setItem(KEYS_OPEN, now ? '1' : '0')
        } catch {
          /* private mode: not remembered */
        }
      }}
    >
      <summary>
        <svg
          width="18"
          height="18"
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          aria-hidden="true"
        >
          <rect x="2" y="5" width="16" height="10" rx="2" />
          <path d="M5 8h1M8 8h1M11 8h1M14 8h1M6 12h8" strokeLinecap="round" />
        </svg>
        <span>Keyboard shortcuts</span>
        <svg
          className="keys-chevron"
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
        >
          <path d="M5 3l5 5-5 5" />
        </svg>
      </summary>
      <dl className="keys-list">
        {KEYS.map(([keys, what]) => (
          <div key={keys.join('+')}>
            <dt>
              {keys.map((k) => (
                <kbd key={k}>{k}</kbd>
              ))}
            </dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
    </details>
  )
}

// The human's last call on each generated image: keep as is, keep with fixed labels,
// regenerate or dump. Everything is saved in this browser; the export holds the kept
// images, their labels (BDD format) and decisions.csv.
// currentId / onSelect: the item shown, when the app keeps it in the URL (#/review/:id);
// without them the view keeps it itself.
const ownTiming = createRunTiming() // without a shell (tests)

export function ReviewView({
  reviewQueue,
  timing = ownTiming,
  toasts,
  active,
  currentId: shownId,
  onSelect,
  onOpenBatch,
  onOpenSingle,
}: {
  reviewQueue: ReviewQueue
  timing?: RunTiming // the app's time per image, for Regenerate's estimate
  toasts?: Toasts // undo for a clear; a regenerate that ends while another tab is shown
  active: boolean
  currentId?: string | null
  onSelect?: (id: string) => void
  // the empty queue's buttons; the shell knows the routes
  onOpenBatch?: () => void
  onOpenSingle?: () => void
}) {
  const { items, loaded, storageError } = useReviewQueue(reviewQueue)
  const [includePassed, setIncludePassed] = useState(false)
  const [filter, setFilter] = useState<Filter>('todo')
  const [ownId, setOwnId] = useState<string | null>(null)
  const currentId = shownId !== undefined ? shownId : ownId
  const setCurrentId = onSelect ?? setOwnId
  const [show, setShow] = useState<Show>('after')
  const [flickBefore, setFlickBefore] = useState(false)
  const [holdBefore, setHoldBefore] = useState(false)
  const [regen, setRegen] = useState<{ id: string; job: Job | null; legacy: boolean; weather: Weather } | null>(null)
  const [regenError, setRegenError] = useState<string | null>(null)
  // the moving extra of a call: the decided row sliding out of the list
  const [celebrate, setCelebrate] = useState(false) // the last image was just decided
  const [leaving, setLeaving] = useState<{ item: ReviewItem; index: number } | null>(null)
  const [looking, setLooking] = useState(false) // everything is decided, but the person opened one again
  const [closing, setClosing] = useState<'stamp' | 'fade' | null>(null) // the last picture: stamped, then fading
  const [cvatOpen, setCvatOpen] = useState(false)
  // the result a regenerate replaced, for "Use seed 42 again"
  const [tried, setTried] = useState<{
    id: string
    seed: number
    was: Pick<ReviewItem, 'result' | 'weather' | 'useDiffusion' | 'edited' | 'decision' | 'decidedAt'>
  } | null>(null)
  const [fresh, setFresh] = useState(false) // a regenerated picture wipes in
  // read when a regenerate ends, so one that ends on another tab can say so
  const activeRef = useRef(active)
  // a layout effect: set as the tab switches, before a run can end
  useLayoutEffect(() => {
    activeRef.current = active
  }, [active])

  const queue = queueOrder(items.filter((i) => inQueue(i, includePassed)))
  const todo = queue.filter((i) => !i.decision)
  const passedCount = items.filter((i) => !inQueue(i, false)).length // the passed ones, in the list or not
  // when the passed rows come in under a list longer than its box, it scrolls on to the first one
  const passedFrom = useRef(0)
  useEffect(() => {
    const el = list.current
    const row = includePassed && (el?.children[passedFrom.current] as HTMLElement | undefined)
    if (el && row && passedFrom.current > 0)
      el.scrollTo?.({ top: row.offsetTop - el.offsetTop - el.clientHeight / 2, behavior: prefersMotion() ? 'smooth' : 'auto' })
  }, [includePassed])
  const passedWaiting = includePassed ? 0 : passedCount
  const listed = filter === 'all' ? queue : filter === 'todo' ? todo : queue.filter((i) => i.decision === filter)
  const current = queue.find((i) => i.id === currentId) ?? todo[0] ?? queue[0] ?? null
  const position = current ? queue.indexOf(current) : -1
  const stats = reviewStats(queue)
  const sourceUrl = useSourceUrl(current)

  const finished = loaded && queue.length > 0 && todo.length === 0 && !looking
  const allDone = finished && closing !== 'stamp'
  const fading = finished && closing === 'fade' // the last picture, over "All reviewed"
  const labels = current ? currentLabels(current) : []
  const edited = current?.edited != null
  const busy = regen !== null && regen.id === current?.id

  // read when a regenerate ends: is it still on screen, and have its steps been shown
  const stepsShown = useRef<(() => void) | null>(null)
  const shownIdRef = useRef<string | null>(null)
  const shownNow = current?.id ?? null
  useEffect(() => {
    shownIdRef.current = shownNow
    return () => stepsShown.current?.() // another image: do not wait for steps nobody sees
  }, [shownNow])

  useEffect(() => {
    if (show !== 'flick') return
    const timer = setInterval(() => setFlickBefore((b) => !b), FLICK_MS)
    return () => clearInterval(timer)
  }, [show])

  useEffect(() => {
    if (!celebrate) return
    const timer = setTimeout(() => setCelebrate(false), 2600)
    return () => clearTimeout(timer)
  }, [celebrate])

  useEffect(() => {
    if (!fresh) return
    const timer = setTimeout(() => setFresh(false), 1000)
    return () => clearTimeout(timer)
  }, [fresh])

  // the list follows the image under review (arrow keys, the next one after a call)
  const list = useRef<HTMLUListElement>(null)
  const currentKey = current?.id
  useEffect(() => {
    const box = list.current
    const row = box?.querySelector('[aria-current]')
    if (!box || !row || !active) return
    const b = box.getBoundingClientRect()
    const r = row.getBoundingClientRect()
    const by = r.top < b.top ? r.top - b.top - 8 : r.bottom > b.bottom ? r.bottom - b.bottom + 8 : 0
    if (by) box.scrollBy?.({ top: by, behavior: prefersMotion() ? 'smooth' : 'auto' })
  }, [currentKey, active, filter])

  const showBefore = holdBefore || show === 'before' || (show === 'flick' && flickBefore)

  function go(step: number) {
    if (queue.length === 0 || position < 0) return
    setLooking(true)
    setCurrentId(queue[(position + step + queue.length) % queue.length].id)
  }

  function nextTodo(after: ReviewItem) {
    const rest = queue.slice(queue.indexOf(after) + 1).concat(queue.slice(0, queue.indexOf(after)))
    const next = rest.find((i) => !i.decision)
    setCurrentId(next ? next.id : after.id)
  }

  function decide(decision: HumanDecision) {
    if (!current || busy || allDone || closing) return
    if (decision === 'keep' && edited) return
    if (decision === 'fixed' && !edited) return
    const item = current
    if (item.decision === decision) {
      // the call it already has: takes it back, and stays here
      reviewQueue.update(item.id, { decision: null, decidedAt: null })
      return
    }
    const last = !todo.some((i) => i.id !== item.id) // nothing is left to go after it
    if (prefersMotion()) {
      stampCall(decision, last)
      const index = listed.findIndex((i) => i.id === item.id)
      if (filter === 'todo' && index >= 0) setLeaving({ item, index })
    }
    reviewQueue.update(item.id, { decision, decidedAt: new Date().toISOString() })
    nextTodo(item)
    if (last) {
      setLooking(false) // also after a call changed on a picture opened again
      const celebrates = !item.decision
      if (prefersMotion()) {
        setClosing('stamp')
        setTimeout(() => {
          setClosing('fade')
          setCelebrate(celebrates)
          setTimeout(() => setClosing(null), 1500) // the fade's end does it; this is in case it never runs
        }, 450)
      } else setCelebrate(celebrates)
    }
    setTried(null)
  }

  function changeLabels(next: typeof labels) {
    if (!current) return
    const same = labelsEqual(next, startLabels(current))
    reviewQueue.update(current.id, {
      edited: same ? null : next,
      // a call made on other labels no longer holds
      ...(current.decision && current.decision !== 'dump' ? { decision: null, decidedAt: null } : {}),
    })
  }

  async function regenerate(pick: RegenPick, useDiffusion: boolean) {
    if (!current || regen || allDone || closing) return
    const item = current
    const weather = pickWeather(item.weather, pick)
    let older = false // an older server shows no steps
    setRegen({ id: item.id, job: null, legacy: false, weather })
    setRegenError(null)
    try {
      const file = new File([item.source], item.sourceName, { type: item.source.type || 'image/jpeg' })
      const run = await runGeneration(
        { file, weather, useDiffusion, labels: item.labels },
        ({ job, legacy }) => {
          older = legacy
          setRegen({ id: item.id, job, legacy, weather })
        },
      )
      timing.record(useDiffusion ? 'diffusion' : 'preview', run.seconds)
      // the last steps are still being shown: the new image waits for them (never for long)
      if (!older && prefersMotion() && activeRef.current && shownIdRef.current === item.id)
        await new Promise<void>((done) => {
          stepsShown.current = done
          setTimeout(done, 14000)
        })
      const { result, weather: old, useDiffusion: oldMode, edited, decision, decidedAt } = item
      setTried({ id: item.id, seed: weather.seed, was: { result, weather: old, useDiffusion: oldMode, edited, decision, decidedAt } })
      setFresh(true)
      setShow((s) => (s === 'before' ? 'after' : s)) // the new image, not the original
      reviewQueue.update(item.id, { result: run.result, weather, useDiffusion, edited: null, decision: null, decidedAt: null, requested: true })
      if (!activeRef.current)
        toasts?.show({
          title: 'New image ready to review',
          body: `${item.sourceName} · seed ${weather.seed}`,
          action: { label: 'Show', run: () => setCurrentId(item.id) },
        })
    } catch (e) {
      setRegenError(failureText(e))
      if (!activeRef.current)
        toasts?.show({
          tone: 'error',
          title: 'Regenerate failed',
          body: `${item.sourceName}: ${failureText(e)}`,
          action: { label: 'Show', run: () => setCurrentId(item.id) },
        })
    } finally {
      stepsShown.current = null
      setRegen(null)
    }
  }

  function download() {
    const blob = new Blob([exportReview(items) as BlobPart], { type: 'application/zip' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'weathergen-review.zip'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  function clearReviewed() {
    // no "are you sure": the toast offers an undo instead
    const gone = items.filter((i) => i.decision)
    if (gone.length === 0) return
    reviewQueue.remove(gone.map((i) => i.id))
    toasts?.show({
      tone: 'info',
      title: `Removed ${gone.length} reviewed image${gone.length === 1 ? '' : 's'}`,
      body: 'Download the decisions first if you need them.',
      duration: 10000,
      action: { label: 'Undo', run: () => reviewQueue.restore(gone) },
    })
  }

  // review keys: K F R D, arrows, hold Space for the original
  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null
    if (e.ctrlKey || e.metaKey || e.altKey || (t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName))) return
    const key = e.key.toLowerCase()
    if (key === 'k') decide('keep')
    else if (key === 'f') decide('fixed')
    else if (key === 'd') decide('dump')
    else if (e.key === 'ArrowLeft') go(-1)
    else if (e.key === 'ArrowRight') go(1)
    else if (e.key === ' ' && !t?.closest('.menu')) {
      e.preventDefault()
      setHoldBefore(true)
    }
  })
  useEffect(() => {
    if (!active) return
    const onKeyUp = (e: KeyboardEvent) => e.key === ' ' && setHoldBefore(false)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
    }
  }, [active])

  const decided = items.filter((i) => i.decision).length
  const activeCvatCount = items.filter((i) => i.decision !== 'dump').length
  const downloadText = `Download ${decided} reviewed (.zip)`

  // after a regenerate: is the new seed better, and the way back to the old one
  const compare = (() => {
    if (!tried || !current || busy || edited || tried.id !== current.id || tried.seed !== current.weather.seed) return null
    const now = current.result.verification
    const old = tried.was.result.verification
    const said = now && old && now.baseline > 0
    return {
      image: tried.was.result.image,
      text: !said
        ? `was seed ${tried.was.weather.seed}`
        : now.baseline !== old.baseline
          ? `was ${old.kept} of ${old.baseline}`
          : now.kept === old.kept
            ? 'same as before'
            : `was ${old.kept}`,
      back: () => {
        reviewQueue.update(current.id, tried.was)
        setTried(null)
        setFresh(true)
      },
    }
  })()

  // the row of the image just decided, sliding out where it was (gone from the list already)
  const ghostAt =
    leaving && !listed.some((i) => i.id === leaving.item.id) ? Math.min(leaving.index, listed.length) : -1
  const ghost = leaving && (
    <li key={`leaving-${leaving.item.id}`} className="leaving" aria-hidden="true" onAnimationEnd={() => setLeaving(null)}>
      <span className="review-row">
        <RowBody item={leaving.item} />
      </span>
    </li>
  )
  const percent = queue.length ? Math.round((stats.reviewed / queue.length) * 100) : 0
  const share = (n: number) => ({ width: `${(n / Math.max(1, queue.length)) * 100}%` })

  return (
    <>
      <main className="main">
        <header className="topbar review-top">
          <h1>Review queue</h1>
          {current && (!allDone || fading) && (
            // the image's name and the check's call share the title's row, so the picture gets the height
            <section className={`review-now${fading ? ' fading' : ''}`} aria-label="Current image" inert={fading}>
              <div className="review-title">
                <h2 title={`${stem(current.sourceName)} · ${current.weatherName}`}>
                  <RowName name={stem(current.sourceName)} /> <span className="muted">· {current.weatherName}</span>
                </h2>
                <CheckSays key={current.id} item={current} tried={compare?.text} />
              </div>
              <div className="review-nav" role="group" aria-label="Images">
                <ArrowButton to="previous" onClick={() => go(-1)} />
                <span>
                  {position + 1} of {queue.length}
                </span>
                <ArrowButton to="next" onClick={() => go(1)} />
              </div>
            </section>
          )}
          {storageError ? (
            <p className="muted small">{storageError}</p>
          ) : (
            <span className="saved-mark" role="img" aria-label="Saved in this browser" title="Saved in this browser">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M7 18h10a4 4 0 0 0 .6-8 6 6 0 0 0-11.4 1.6A3.3 3.3 0 0 0 7 18z" />
                <path d="M9.5 13.5l2 2 3.5-4" />
              </svg>
            </span>
          )}
        </header>

        {loaded && queue.length === 0 ? (
          // the review card keeps its place, so nothing jumps when the first image arrives
          <section className="card review-card review-empty" aria-label="Nothing to review">
            <div className="empty-stage">
              <DriftingClouds />
              <Mascot size={184} watch clipboard />
              <h2>Nothing to review yet</h2>
              {(onOpenBatch || onOpenSingle) && (
                <div className="empty-actions">
                  {onOpenBatch && (
                    <button type="button" className="primary" onClick={onOpenBatch}>
                      Run a batch
                    </button>
                  )}
                  {onOpenSingle && (
                    <button type="button" className="secondary" onClick={onOpenSingle}>
                      Generate one image
                    </button>
                  )}
                </div>
              )}
              {passedWaiting > 0 && (
                <PassedWaiting n={passedWaiting} onShow={() => setIncludePassed(true)} />
              )}
            </div>
          </section>
        ) : (
          <div className="review-swap">
            {allDone && (
              <AllDone stats={stats} celebrate={celebrate}>
                <div className="empty-actions">
                  <button type="button" className="primary download-button" onClick={download}>
                    <DownloadIcon /> {downloadText}
                  </button>
                  {activeCvatCount > 0 && (
                    <button type="button" className="secondary" onClick={() => setCvatOpen(true)}>
                      Push to CVAT Online
                    </button>
                  )}
                  {onOpenBatch && (
                    <button type="button" className="secondary" onClick={onOpenBatch}>
                      Run another batch
                    </button>
                  )}
                </div>
                {passedWaiting > 0 && <PassedWaiting n={passedWaiting} onShow={() => setIncludePassed(true)} />}
              </AllDone>
            )}
            {current && (!allDone || fading) && (
              <section
                className={`card review-card${fading ? ' fading' : ''}`}
                aria-label="Image under review"
                inert={fading}
                onAnimationEnd={(e) => fading && e.target === e.currentTarget && setClosing(null)}
              >
                <div className={`review-stage${fresh ? ' fresh' : ''}`}>
                  <LabelEditor
                    itemKey={`${current.id}:${current.weather.seed}`}
                    src={`data:image/jpeg;base64,${current.result.image}`}
                    alt="generated"
                    before={{ src: sourceUrl, shown: showBefore, tag: show !== 'before', wipe: show === 'wipe', labels: current.labels }}
                    labels={labels}
                    start={startLabels(current)}
                    verification={current.result.verification}
                    onChange={changeLabels}
                    active={active && !busy}
                    toolbarEnd={<ShowSwitch show={show} onShow={setShow} />}
                  />
                  {busy && (
                    <div className="stage-busy">
                      <RegenSteps job={regen.job} legacy={regen.legacy} weather={regen.weather} source={sourceUrl} onShown={() => stepsShown.current?.()} />
                      <span className="stage-tag" role="status">
                        Trying seed {current.weather.seed + 1}
                      </span>
                    </div>
                  )}
                </div>

                {regenError && (
                  <p role="alert" className="error">
                    {regenError}
                  </p>
                )}

                <div className="decision-bar" role="group" aria-label="Decision">
                  <CallButton
                    call="keep"
                    made={current.decision}
                    main={!edited}
                    disabled={edited || busy}
                    title={edited ? 'You changed the labels' : undefined}
                    onClick={() => decide('keep')}
                  />
                  <CallButton
                    call="fixed"
                    made={current.decision}
                    main={edited}
                    disabled={!edited || busy}
                    title={edited ? undefined : 'Change a label first'}
                    onClick={() => decide('fixed')}
                  />
                  <RegenerateMenu
                    key={`${current.id}:${current.weather.seed}`}
                    item={current}
                    timing={timing}
                    disabled={busy || regen !== null}
                    active={active}
                    onPick={(pick, useDiffusion) => void regenerate(pick, useDiffusion)}
                  />
                  <CallButton call="dump" made={current.decision} disabled={busy} onClick={() => decide('dump')} />
                  {edited ? (
                    <span className="undo-call">
                      <span role="status" className="visually-hidden">
                        Labels changed
                      </span>
                      <button type="button" className="secondary" onClick={() => changeLabels(startLabels(current))}>
                        Reset labels
                      </button>
                    </span>
                  ) : compare ? (
                    <BackButton
                      image={compare.image}
                      title="Bring back: the image from before Regenerate"
                      onClick={compare.back}
                    >
                      Bring back
                    </BackButton>
                  ) : null}
                </div>
              </section>
            )}
          </div>
        )}
      </main>

      <aside className="settings review-side" aria-label="Queue and export">
        <section className="card queue-card" aria-label="To review">
          {queue.length > 0 && (
            <section className="queue-progress" aria-label="Review progress">
              <div className="queue-head">
                <h3>
                  <b>{stats.reviewed}</b> of {queue.length} reviewed
                </h3>
                <HoverTip id="review-score" label={<InfoIcon label="About the score" />}>
                  <dl>
                    <dt>Score</dt> <dd>counts only “Keep as is”</dd>
                    <dt>Order</dt> <dd>rejects first, then reviews</dd>
                    {stats.clearCalls > 0 && (
                      <>
                        <dt>Auto</dt>{' '}
                        <dd>
                          agreed with you on {stats.agreed} of {stats.clearCalls}
                        </dd>
                      </>
                    )}
                  </dl>
                </HoverTip>
              </div>
              <div
                className="run-bar"
                role="progressbar"
                aria-label="Review progress"
                aria-valuenow={percent}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <i className="pass" style={share(stats.keep)} />
                <i className="fixed" style={share(stats.fixed)} />
                <i className="reject" style={share(stats.dump)} />
              </div>
              {/* the counts are also the list's filter; the chosen one again shows all */}
              <div className="review-stats" role="group" aria-label="List">
                {(
                  [
                    ['todo', queue.length - stats.reviewed, 'to go', 'tone-todo'],
                    ['keep', stats.keep, 'kept', 'tone-pass'],
                    ['fixed', stats.fixed, 'fixed', 'tone-kept'],
                    ['dump', stats.dump, 'dumped', 'tone-reject'],
                  ] as const
                ).map(([f, n, label, tone]) => (
                  <button
                    key={f}
                    type="button"
                    className={tone}
                    aria-pressed={filter === f}
                    title={filter === f ? 'Show all' : `Show ${LIST_TITLE[f].toLowerCase()}`}
                    onClick={() => setFilter(filter === f ? 'all' : f)}
                  >
                    <b>{n}</b> {label}
                  </button>
                ))}
              </div>
            </section>
          )}
          <div className="list-head">
            <h3>
              {queue.length ? (
                <>
                  {LIST_TITLE[filter]} <span className="muted">· {listed.length}</span>
                </>
              ) : (
                'Your four calls'
              )}
            </h3>
          </div>
          {listed.length > 0 ? (
            <ul className="review-list" ref={list}>
              {listed.flatMap((i, n) => [
                ...(ghostAt === n ? [ghost] : []),
                <li key={i.id}>
                  <button
                    type="button"
                    className="review-row"
                    aria-current={i.id === current?.id ? 'true' : undefined}
                    onClick={() => {
                      setLooking(true)
                      setCurrentId(i.id)
                    }}
                  >
                    <RowBody item={i} />
                  </button>
                </li>,
              ])}
              {ghostAt === listed.length && ghost}
            </ul>
          ) : queue.length ? (
            <p className="muted small">{filter === 'todo' ? 'None to go.' : 'None here.'}</p>
          ) : (
            <FourCalls />
          )}
          {/* the passed images skip the queue: the list's last row brings them in */}
          {passedCount > 0 && (
            <button
              type="button"
              className="passed-row"
              aria-expanded={includePassed}
              onClick={() => {
                if (!includePassed) passedFrom.current = listed.length
                setIncludePassed(!includePassed)
              }}
            >
              <span className="passed-mark">
                <TickIcon />
              </span>
              {includePassed ? `Hide the ${passedCount} passed` : `${passedCount} passed the check`}
              <svg className="passed-chevron" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          )}
        </section>

        {/* stays at the bottom of the column */}
        <div className="review-foot">
          <section className="card photo-card export-card" aria-label="Export">
            <div className="queue-head">
              <h3>Export</h3>
              <span className="export-tools">
                {decided > 0 && (
                  <button
                    type="button"
                    className="secondary bin-button"
                    aria-label="Clear reviewed from this browser"
                    onClick={clearReviewed}
                  >
                    <TrashIcon />
                    Clear reviewed
                  </button>
                )}
                <HoverTip id="review-export" label={<InfoIcon label="What the zip holds" />}>
                  <dl>
                    <dt>Images</dt> <dd>the ones you kept</dd>
                    <dt>Labels</dt> <dd>one BDD100K .json</dd>
                    <dt>Calls</dt> <dd>yours and the check’s (decisions.csv)</dd>
                  </dl>
                </HoverTip>
              </span>
            </div>
            <button type="button" className="primary download-button" disabled={decided === 0} onClick={download}>
              <DownloadIcon />
              {decided === 0 ? 'Nothing reviewed yet' : downloadText}
            </button>
            <button
              type="button"
              className="secondary download-button"
              disabled={activeCvatCount === 0}
              onClick={() => setCvatOpen(true)}
            >
              Push to CVAT Online ({activeCvatCount})
            </button>
          </section>
          <Shortcuts />
        </div>
      </aside>
      {cvatOpen && <CvatExportDialog items={items} onClose={() => setCvatOpen(false)} />}
    </>
  )
}
