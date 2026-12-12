import { useLayoutEffect, useRef, useState } from 'react'
import { Link, NavLink, useNavigate } from 'react-router'
import { Logo, NavIcon } from '../shared/ui/icons/icons'
import { useMedia } from '../shared/ui/media/useMedia'
import { Bump } from '../shared/ui/motion/Bump'
import { placeThumb, slideThumb } from '../shared/ui/motion/slideThumb'
import { inQueue, useReviewQueue, type ReviewQueue } from '../features/review'
import { PATHS, type View } from './routes'

const FOLDED_KEY = 'weathergen.sidebar.folded'

function readFolded(): boolean {
  try {
    return localStorage.getItem(FOLDED_KEY) === '1'
  } catch {
    return false
  }
}

// Left column: logo, the studio views and the review queue (with its to-do count). A view
// that is working shows its status next to its tab (a dot when folded).
// On a computer it folds to icons only; the choice is remembered in this browser.
export function Sidebar({
  reviewQueue,
  status = {},
}: {
  reviewQueue: ReviewQueue
  status?: Partial<Record<View, string | null>>
}) {
  const { items } = useReviewQueue(reviewQueue)
  const [chosen, setFolded] = useState(readFolded)
  // a tablet or a small window has no room for the names: icons only, whatever was chosen
  const narrow = useMedia('(min-width: 761px) and (max-width: 1100px)')
  const folded = chosen || narrow
  function toggle() {
    const next = !chosen
    setFolded(next)
    try {
      localStorage.setItem(FOLDED_KEY, next ? '1' : '0')
    } catch {
      // private window or blocked storage: the choice lasts until reload
    }
  }
  const todo = items.filter((i) => !i.decision && inQueue(i, false)).length
  const item = (v: View, label: string, icon: 'generate' | 'batch' | 'review' | 'cvat', count?: number) => (
    <NavLink
      className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}
      to={PATHS[v]}
      end={v === 'single'}
      replace
      title={folded ? label : undefined}
    >
      <NavIcon name={icon} />
      {/* the status sits under the name: next to it, it did not fit the sidebar's width */}
      <span className="nav-text">
        <span className="nav-label">{label}</span>
        {status[v] && (
          <span className="nav-status" title={status[v] ?? undefined}>
            <span className="nav-status-dot" aria-hidden="true" />
            <span className="nav-status-text">{status[v]}</span>
          </span>
        )}
      </span>
      {count ? (
        <span className="nav-count" aria-label={`${count} to review`}>
          <Bump value={count} />
        </span>
      ) : null}
    </NavLink>
  )
  return (
    <nav className={`sidebar${folded ? ' folded' : ''}`} aria-label="Main">
      <Link className="brand" to={PATHS.single} replace aria-label="WeatherGen">
        <Logo />
        <span>WeatherGen</span>
      </Link>
      <div className="nav-group">
        <p className="nav-heading">Studio</p>
        {item('single', 'Generate', 'generate')}
        {item('batch', 'Batch', 'batch')}
      </div>
      <div className="nav-group">
        <p className="nav-heading">Review</p>
        {item('review', 'Review queue', 'review', todo)}
        {item('cvat', 'CVAT', 'cvat')}
      </div>
      {!narrow && <button
        type="button"
        className="nav-item sidebar-toggle"
        aria-label={folded ? 'Show the menu' : 'Fold the menu'}
        title={folded ? 'Show the menu' : undefined}
        aria-expanded={!folded}
        onClick={toggle}
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <path d="M9 4v16M16 10l-2 2 2 2" />
        </svg>
        <span className="nav-label">Fold menu</span>
      </button>}
    </nav>
  )
}

// The view whose switch was last on screen: a top bar that mounts on the first visit to its view
// slides its pill from there.
let lastShown: View | null = null

// S1: one dark pill under the chosen button that slides to the other one with a spring and
// resizes to fit it. Single and batch each have their own top bar and only the shown one can
// be measured, so the pill always slides from the button of the view we came from: the switch
// on the page that just came in plays the move.
function useSlidingThumb(view: View) {
  const group = useRef<HTMLDivElement>(null)
  const thumb = useRef<HTMLSpanElement>(null)
  const last = useRef<View | null>(null)
  useLayoutEffect(() => {
    const box = group.current
    const pill = thumb.current
    if (!box || !pill) return
    const at = (v: View | null) => box.querySelector<HTMLElement>(`button[data-view="${v}"]`)
    const place = () => placeThumb(pill, at(view))
    const from = at(last.current ?? lastShown)
    last.current = view
    if (!place()) return
    lastShown = view
    slideThumb(pill, from, at(view))
    // the font may come in after the first layout and change the buttons' widths
    const again = () => void place()
    void document.fonts?.ready.then(again)
    window.addEventListener('resize', again)
    return () => window.removeEventListener('resize', again)
  }, [view])
  return { group, thumb }
}

// Title and the Single / Batch switch at the top of the main column.
export function Topbar({ title, view }: { title: string; view: View }) {
  const navigate = useNavigate()
  const onView = (v: View) => navigate(PATHS[v], { replace: true })
  const { group, thumb } = useSlidingThumb(view)
  return (
    <header className="topbar">
      <h1>{title}</h1>
      <div ref={group} className="mode-switch sliding" role="group" aria-label="Mode">
        <span ref={thumb} className="mode-thumb" aria-hidden="true" />
        <button type="button" data-view="single" aria-pressed={view === 'single'} onClick={() => onView('single')}>
          Single
        </button>
        <button type="button" data-view="batch" aria-pressed={view === 'batch'} onClick={() => onView('batch')}>
          Batch
        </button>
      </div>
    </header>
  )
}
