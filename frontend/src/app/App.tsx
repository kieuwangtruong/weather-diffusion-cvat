import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { HashRouter, matchRoutes, Navigate, useLocation, useNavigate } from 'react-router'
import { createReviewQueue, toReviewItem } from '../features/review'
import { SingleView } from '../features/single'
import type { FinishedRun } from '../shared/api/run'
import { createRunTiming } from '../shared/lib/runTiming'
import { createToasts } from '../shared/ui/toast/toasts'
import { Toaster } from '../shared/ui/toast/Toaster'
import { installRipple } from '../shared/ui/motion/ripple'
import { CvatPage } from './CvatPage'
import { Sidebar, Topbar } from './Layout'
import { usePageSlide } from './pageSlide'
import { batchItemPath, PATHS, reviewItemPath, ROUTES, viewOf, type View } from './routes'

// Route-level code splitting: batch and review are loaded on their first visit, or earlier when
// the browser is idle. Single is the landing view, so it is in the main bundle.
const loadBatch = () => import('../features/batch')
const loadReview = () => import('../features/review/page')
const BatchView = lazy(() => loadBatch().then((m) => ({ default: m.BatchView })))
const ReviewView = lazy(() => loadReview().then((m) => ({ default: m.ReviewView })))

// Fetch the batch and review code once the first view is up, so the first visit to them
// does not wait for the network.
function usePreloadViews() {
  useEffect(() => {
    const preload = () => void Promise.all([loadBatch(), loadReview()]).catch(() => {}) // retried on visit
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(preload, { timeout: 3000 })
      return () => cancelIdleCallback(id)
    }
    const id = setTimeout(preload, 1000)
    return () => clearTimeout(id)
  }, [])
}

export default function App() {
  useEffect(() => installRipple(), []) // pressed buttons ripple from the pointer
  return (
    <HashRouter>
      <Shell />
    </HashRouter>
  )
}

// The route picks the view; a view is mounted on its first visit and then stays mounted, so a
// batch keeps running (and the single image keeps its photo, settings and result) while another
// view is shown. Item routes open a batch item (#/batch/:key) or a review item (#/review/:id).
// Features never import each other: the shell hands single and batch results to the review queue.
function Shell() {
  const location = useLocation()
  const leaf = matchRoutes(ROUTES, location)?.at(-1)
  const view: View = viewOf(leaf?.route.id) ?? 'single'
  const params = leaf?.params ?? {}
  const navigate = useNavigate()

  const [visited, setVisited] = useState<ReadonlySet<View>>(() => new Set([view]))
  if (!visited.has(view)) setVisited(new Set(visited).add(view))

  // the review item last shown, so going back to #/review shows it again
  const [lastReviewId, setLastReviewId] = useState<string | null>(null)
  if (view === 'review' && params.id && params.id !== lastReviewId) setLastReviewId(params.id)
  const reviewId = view === 'review' ? (params.id ?? lastReviewId) : lastReviewId

  usePreloadViews()
  const [timing] = useState(createRunTiming) // one estimate for single, batch and review
  const [reviewQueue] = useState(() => createReviewQueue()) // saved in this browser
  const [toasts] = useState(createToasts) // one corner of notes for every view
  const sendToReview = useCallback(
    (run: FinishedRun, requested?: boolean) => void reviewQueue.add(toReviewItem(run, requested)),
    [reviewQueue],
  )
  const openBatchItem = useCallback(
    (key: string | null) => navigate(key === null ? PATHS.batch : batchItemPath(key), { replace: true }),
    [navigate],
  )
  // bring a view to the front (toast actions: "Show", "Open review")
  const showSingle = useCallback(() => navigate(PATHS.single, { replace: true }), [navigate])
  const showBatch = useCallback(() => navigate(PATHS.batch, { replace: true }), [navigate])
  const openReview = useCallback(() => navigate(PATHS.review, { replace: true }), [navigate])
  const openCvat = useCallback(() => navigate(PATHS.cvat, { replace: true }), [navigate])
  const selectReviewItem = useCallback((id: string) => navigate(reviewItemPath(id), { replace: true }), [navigate])

  // what single and batch are doing, shown next to their tab in the sidebar (null: idle)
  const [status, setStatus] = useState<Partial<Record<View, string | null>>>({})
  const singleStatus = useCallback((s: string | null) => setStatus((p) => (p.single === s ? p : { ...p, single: s })), [])
  const batchStatus = useCallback((s: string | null) => setStatus((p) => (p.batch === s ? p : { ...p, batch: s })), [])

  // a new tab always starts at the top (the views stay mounted, so they would keep their scroll)
  const shellRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (document.scrollingElement) document.scrollingElement.scrollTop = 0
    shellRef.current
      ?.querySelectorAll<HTMLElement>('.view:not([hidden]) > .main, .view:not([hidden]) > .settings')
      .forEach((el) => (el.scrollTop = 0))
  }, [view])
  usePageSlide(shellRef, view) // P2: the new page slides in from the menu's direction

  return (
    <div className="ground">
      <div className="shell" ref={shellRef}>
        <Sidebar reviewQueue={reviewQueue} status={status} />
        <div className="view" data-view="single" hidden={view !== 'single'}>
          <SingleView
            header={<Topbar title="Generate" view={view} />}
            timing={timing}
            toasts={toasts}
            active={view === 'single'}
            onShow={showSingle}
            onOpenReview={openReview}
            onSendToReview={sendToReview}
            onStatus={singleStatus}
          />
        </div>
        {/* The Suspense boundaries are always there, so a first visit (a router transition)
            keeps showing the current view until the new one has loaded, instead of a blank
            fallback; the switch then happens in one frame. */}
        <Suspense fallback={null}>
          {visited.has('batch') && (
            <div className="view" data-view="batch" hidden={view !== 'batch'}>
              <BatchView
                header={<Topbar title="Generate · batch" view={view} />}
                timing={timing}
                toasts={toasts}
                active={view === 'batch'}
                onShow={showBatch}
                onSendToReview={sendToReview}
                onOpenReview={openReview}
                openKey={view === 'batch' ? (params.key ?? null) : null}
                onOpenItem={openBatchItem}
                onStatus={batchStatus}
              />
            </div>
          )}
        </Suspense>
        <Suspense fallback={null}>
          {visited.has('review') && (
            <div className="view" data-view="review" hidden={view !== 'review'}>
              <ReviewView
                reviewQueue={reviewQueue}
                timing={timing}
                toasts={toasts}
                active={view === 'review'}
                currentId={reviewId}
                onSelect={selectReviewItem}
                onOpenBatch={showBatch}
                onOpenSingle={showSingle}
                onOpenCvat={openCvat}
              />
            </div>
          )}
        </Suspense>
        <Suspense fallback={null}>
          {visited.has('cvat') && (
            <div className="view" data-view="cvat" hidden={view !== 'cvat'}>
              <CvatPage reviewQueue={reviewQueue} onOpenReview={openReview} />
            </div>
          )}
        </Suspense>
        {!leaf && <Navigate to={PATHS.single} replace />}
      </div>
      <Toaster toasts={toasts} />
    </div>
  )
}
