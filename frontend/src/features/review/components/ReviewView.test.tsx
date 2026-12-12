import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Verification } from '../../../shared/api/client'
import { DEFAULT_WEATHER } from '../../../shared/lib/presets'
import { answerJobs, verification } from '../../../shared/api/fakeServer'
import { makeItem, type ReviewItem } from '../model/review'
import { createReviewQueue, memoryStore, type ReviewStore } from '../model/reviewQueue'
import { createToasts } from '../../../shared/ui/toast/toasts'
import { Toaster } from '../../../shared/ui/toast/Toaster'
import { ReviewView } from './ReviewView'

afterEach(() => vi.restoreAllMocks())

const check = (decision: Verification['decision'], kept: boolean): Verification =>
  verification({
    decision,
    reasons: kept ? [] : ['1 of 2 labeled objects kept (0.50 < 0.70); 1 lost'],
    kept: kept ? 2 : 1,
    kept_rate: kept ? 1 : 0.5,
    invented: 1,
    objects: [
      { index: 0, category: 'car', box: [10, 10, 60, 50], size: 'medium', kept: true, iou: 0.8 },
      { index: 1, category: 'car', box: [100, 10, 160, 60], size: 'medium', kept, iou: kept ? 0.7 : null },
    ],
    invented_objects: [{ box: [200, 20, 240, 60], label: 'person', score: 0.8 }],
  })

function seed(name: string, decision: Verification['decision'], addedAt: string, kept = true): ReviewItem {
  return {
    ...makeItem({
      sourceName: `${name}.jpg`,
      source: new Blob(['x'], { type: 'image/jpeg' }),
      weather: { ...DEFAULT_WEATHER, precipitation: 85 },
      weatherId: 'rain',
      weatherName: 'Rainy',
      useDiffusion: false,
      labels: [
        { box: [10, 10, 60, 50], category: 'car' },
        { box: [100, 10, 160, 60], category: 'car' },
      ],
      result: { image: 'AAAA', meta: {}, verification: check(decision, kept) },
    }),
    addedAt,
  }
}

async function renderReview(items: ReviewItem[]) {
  const store: ReviewStore = memoryStore()
  for (const i of items) await store.put(i)
  const toasts = createToasts()
  render(
    <>
      <ReviewView reviewQueue={createReviewQueue(store)} toasts={toasts} active />
      <Toaster toasts={toasts} />
    </>,
  )
  await screen.findByRole('region', { name: 'Image under review' })
  // jsdom loads no images: give the generated one its pixel size so the boxes draw
  const img = screen.getByAltText('generated')
  Object.defineProperty(img, 'naturalWidth', { value: 320 })
  Object.defineProperty(img, 'naturalHeight', { value: 180 })
  fireEvent.load(img)
  return store
}

// the title's row: the image's name, the check's call, the arrows
const now = () => screen.getByRole('region', { name: 'Current image' })
const card = () => screen.getByRole('region', { name: 'Image under review' })

describe('Review queue', () => {
  it('shows rejects first and leaves passed images out', async () => {
    await renderReview([seed('aaa', 'review', '1'), seed('bbb', 'reject', '2', false), seed('ccc', 'pass', '3')])
    expect(within(now()).getByRole('heading')).toHaveTextContent('bbb · Rainy')
    // the check's call and what it found stand next to the name; the rows say it too
    expect(within(now()).getByRole('region', { name: 'Label check' })).toHaveTextContent('Rejected1 of 2 matched · 1 medium car lost')
    expect(now()).toHaveTextContent('1 of 2')
    // the legend counts only the kinds that are there
    expect(card().querySelector('.legend')).toHaveTextContent('1 kept1 lost1 new')
    const list = screen.getByRole('region', { name: 'To review' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    const passed = within(list).getByRole('button', { name: '1 passed the check' })
    expect(passed).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(passed)
    expect(passed).toHaveAttribute('aria-expanded', 'true')
    expect(passed).toHaveTextContent('Hide the 1 passed')
    expect(within(list).getAllByRole('listitem')).toHaveLength(3)
  })

  it('shows the way to get images while the queue is empty, and offers the passed ones', async () => {
    const store: ReviewStore = memoryStore()
    await store.put(seed('ccc', 'pass', '1'))
    const onOpenBatch = vi.fn()
    render(<ReviewView reviewQueue={createReviewQueue(store)} active onOpenBatch={onOpenBatch} onOpenSingle={() => {}} />)
    const empty = await screen.findByRole('region', { name: 'Nothing to review' })
    await userEvent.click(within(empty).getByRole('button', { name: 'Run a batch' }))
    expect(onOpenBatch).toHaveBeenCalled()
    expect(empty).toHaveTextContent('1 passed image waits')
    await userEvent.click(within(empty).getByRole('button', { name: 'Review them too' }))
    expect(await screen.findByRole('region', { name: 'Current image' })).toHaveTextContent('ccc')
  })

  it('keeps an image as is and moves on to the next one', async () => {
    const store = await renderReview([seed('aaa', 'review', '1'), seed('bbb', 'reject', '2', false)])
    await userEvent.click(screen.getByRole('button', { name: /Keep as is/ }))
    expect(within(now()).getByRole('heading')).toHaveTextContent('aaa · Rainy')
    expect(screen.getByRole('region', { name: 'Review progress' })).toHaveTextContent('1 of 2 reviewed')
    await waitFor(async () => expect((await store.all()).find((i) => i.sourceName === 'bbb.jpg')?.decision).toBe('keep'))
    // the check said reject, the reviewer kept it as is: a disagreement (shown in the score's popover)
    await userEvent.hover(screen.getByRole('img', { name: 'About the score' }))
    expect(screen.getByRole('tooltip')).toHaveTextContent('agreed with you on 0 of 1')
    // the counts filter the list; the chosen one again shows all
    const list = screen.getByRole('region', { name: 'To review' })
    const counts = within(list).getByRole('group', { name: 'List' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(1) // to do
    await userEvent.click(within(counts).getByRole('button', { name: /kept/ }))
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(within(list).getByRole('listitem')).toHaveTextContent('bbb')
    await userEvent.click(within(counts).getByRole('button', { name: /kept/ }))
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
  })

  it('takes the keys: D dumps, arrows move', async () => {
    await renderReview([seed('aaa', 'review', '1'), seed('bbb', 'review', '2')])
    await userEvent.keyboard('{ArrowRight}')
    expect(within(now()).getByRole('heading')).toHaveTextContent('bbb')
    await userEvent.keyboard('d')
    expect(screen.getByRole('region', { name: 'Review progress' })).toHaveTextContent(/1\s*dumped/)
  })

  it('draws the labels passed in on the original', async () => {
    await renderReview([seed('aaa', 'reject', '1', false)])
    await userEvent.click(screen.getByRole('button', { name: 'Before' }))
    expect(card().querySelectorAll('rect.yours')).toHaveLength(2)
    expect(card().querySelectorAll('rect.kept, rect.lost, rect.invented')).toHaveLength(0)
    expect(card().querySelector('.legend')).toHaveTextContent('2 labels of yours')
    await userEvent.click(screen.getByRole('button', { name: 'After' }))
    expect(card().querySelectorAll('rect.yours')).toHaveLength(0)
  })

  it('keeps the detector boxes on the original when no labels were passed in', async () => {
    await renderReview([{ ...seed('aaa', 'reject', '1', false), labels: [] }])
    await userEvent.click(screen.getByRole('button', { name: 'Before' }))
    expect(card().querySelectorAll('rect.yours')).toHaveLength(0)
    expect(card().querySelectorAll('rect.kept, rect.lost').length).toBeGreaterThan(0)
  })

  it('zooms the image and hides the labels', async () => {
    await renderReview([seed('aaa', 'review', '1')])
    const zoom = screen.getByRole('group', { name: 'Zoom' })
    expect(within(zoom).getByRole('button', { name: 'Zoom out' })).toBeDisabled()
    await userEvent.click(within(zoom).getByRole('button', { name: 'Zoom in' }))
    expect(within(zoom).getByRole('button', { name: 'Fit the image' })).toHaveTextContent('150%')
    await userEvent.keyboard('0')
    expect(within(zoom).getByRole('button', { name: 'Fit the image' })).toHaveTextContent('100%')

    expect(screen.getAllByRole('button', { name: /^car,/ })).toHaveLength(2)
    await userEvent.keyboard('h')
    expect(screen.queryAllByRole('button', { name: /^car,/ })).toHaveLength(0)
    await userEvent.click(screen.getByRole('button', { name: 'Hide labels' }))
    expect(screen.getAllByRole('button', { name: /^car,/ })).toHaveLength(2)
  })

  it('folds the keyboard shortcuts away and remembers when they are open', async () => {
    localStorage.removeItem('weathergen.review.keys')
    await renderReview([seed('aaa', 'review', '1')])
    const keys = screen.getByText('Keyboard shortcuts').closest('details')!
    expect(keys).not.toHaveAttribute('open')
    await userEvent.click(screen.getByText('Keyboard shortcuts'))
    expect(keys).toHaveAttribute('open')
    expect(within(keys).getByText('Keep as is')).toBeVisible()
    await waitFor(() => expect(localStorage.getItem('weathergen.review.keys')).toBe('1'))
    localStorage.removeItem('weathergen.review.keys')
  })

  it('shows Before first in the switch and the original in the same view', async () => {
    await renderReview([seed('aaa', 'review', '1')])
    const show = screen.getByRole('group', { name: 'Show' })
    expect(within(show).getAllByRole('button').map((b) => b.textContent)).toEqual(['Before', 'After', 'Flick', 'Wipe'])
    expect(within(show).getByRole('button', { name: 'After' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('only keeps edited labels as "fixed"', async () => {
    const store = await renderReview([seed('aaa', 'review', '1', false)])
    const keepAsIs = screen.getByRole('button', { name: /Keep as is/ })
    const keepFixed = screen.getByRole('button', { name: /Keep my fixes/ })
    expect(keepFixed).toBeDisabled()

    // delete the lost car, then add the new person the detector found
    await userEvent.click(screen.getByRole('button', { name: 'car, lost' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete box' }))
    await userEvent.click(screen.getByRole('button', { name: 'Add the new person as a label' }))
    expect(screen.getByRole('button', { name: 'Category: pedestrian' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reset labels' })).toBeInTheDocument()
    expect(keepAsIs).toBeDisabled()

    await userEvent.click(keepFixed)
    await waitFor(async () => {
      const [saved] = await store.all()
      expect(saved.decision).toBe('fixed')
      expect(saved.edited).toEqual([
        { box: [10, 10, 60, 50], category: 'car' },
        { box: [200, 20, 240, 60], category: 'pedestrian' },
      ])
    })
  })

  it('undoes a label change and resets to the original labels', async () => {
    await renderReview([seed('aaa', 'review', '1', false)])
    await userEvent.click(screen.getByRole('button', { name: 'car, kept' }))
    await userEvent.click(screen.getByRole('button', { name: 'Category: car' }))
    await userEvent.keyboard('d') // the menu's keys are not the review's
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'truck' }))
    expect(screen.getByRole('button', { name: 'truck, edited' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByRole('button', { name: 'car, kept' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reset labels' })).not.toBeInTheDocument()
  })

  it('regenerates with the next seed and the original labels', async () => {
    const result = { image: 'BBBB', meta: {}, verification: check('pass', true) }
    const fetchMock = answerJobs(result)
    const store = await renderReview([seed('aaa', 'reject', '1', false)])
    await userEvent.click(screen.getByRole('button', { name: /Regenerate/ }))
    await userEvent.click(screen.getByRole('menuitem', { name: /Try again/ }))
    await waitFor(async () => expect((await store.all())[0].weather.seed).toBe(43))
    const body = fetchMock.mock.calls[0][1]?.body as FormData
    expect(body.get('seed')).toBe('43')
    expect(JSON.parse(body.get('boxes') as string)).toHaveLength(2)
    expect(screen.getByAltText('generated')).toHaveAttribute('src', 'data:image/jpeg;base64,BBBB')
  })

  it('regenerates with a quick pick: softer weather, with diffusion', async () => {
    const fetchMock = answerJobs({ image: 'BBBB', meta: {}, verification: check('pass', true) })
    const store = await renderReview([seed('aaa', 'reject', '1', false)])
    await userEvent.keyboard('r')
    const menu = screen.getByRole('menu', { name: 'Regenerate' })
    const diffusion = screen.getByRole('checkbox', { name: 'Real diffusion' })
    expect(diffusion).not.toBeChecked() // as the image was made
    await userEvent.click(diffusion)
    expect(diffusion).toBeChecked()
    expect(within(menu).getByRole('menuitem', { name: /Softer weather/ })).toHaveTextContent('Suggested: 1 label lost')
    await userEvent.click(within(menu).getByRole('menuitem', { name: /Softer weather/ }))
    await waitFor(async () => expect((await store.all())[0]).toMatchObject({ useDiffusion: true, weather: { precipitation: 59, seed: 43 } }))
    const body = fetchMock.mock.calls[0][1]?.body as FormData
    expect(body.get('use_diffusion')).toBe('true')
    expect(body.get('precipitation')).toBe('59')
  })

  it('takes a call back when its button or key is pressed again', async () => {
    const store = await renderReview([seed('aaa', 'review', '1'), seed('bbb', 'reject', '2', false)])
    const decision = async () => (await store.all()).find((i) => i.sourceName === 'bbb.jpg')?.decision
    await userEvent.click(screen.getByRole('button', { name: /Keep as is/ }))
    expect(within(now()).getByRole('heading')).toHaveTextContent('aaa')
    await userEvent.keyboard('{ArrowLeft}')
    expect(within(now()).getByRole('heading')).toHaveTextContent('bbb · Rainy')
    await userEvent.click(screen.getByRole('button', { name: 'Kept as is' }))
    expect(within(now()).getByRole('heading')).toHaveTextContent('bbb · Rainy') // stays on it
    expect(screen.getByRole('button', { name: /Keep as is/ })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('region', { name: 'Review progress' })).toHaveTextContent('0 of 2 reviewed')
    await waitFor(async () => expect(await decision()).toBeNull())
    await userEvent.keyboard('d') // a call, then back with its key
    await userEvent.keyboard('{ArrowLeft}')
    await userEvent.keyboard('d')
    expect(within(now()).getByRole('heading')).toHaveTextContent('bbb · Rainy')
    await waitFor(async () => expect(await decision()).toBeNull())
  })

  it('ends on an all-done stage, and opens a decided image again', async () => {
    await renderReview([seed('aaa', 'review', '1')])
    await userEvent.keyboard('d')
    const done = screen.getByRole('region', { name: 'All reviewed' })
    expect(done).toHaveTextContent('All 1 reviewed')
    expect(done).toHaveTextContent('0 kept as is · 0 fixed · 1 dumped')
    await userEvent.keyboard('k') // no picture, so no call
    expect(done).toHaveTextContent('1 dumped')
    expect(screen.getAllByRole('button', { name: 'Download 1 reviewed (.zip)' })).toHaveLength(2)
    await userEvent.click(screen.getByRole('button', { name: /dumped$/ }))
    await userEvent.click(within(screen.getByRole('region', { name: 'To review' })).getByRole('button', { name: /^aaa/ }))
    expect(now()).toHaveTextContent('aaa')
    // its call is marked
    const bar = screen.getByRole('group', { name: 'Decision' })
    expect(within(bar).getByRole('button', { name: 'Dumped' })).toBeInTheDocument()
    // a call on it, with nothing left to go, ends there again
    await userEvent.keyboard('k')
    expect(screen.getByRole('region', { name: 'All reviewed' })).toHaveTextContent('1 kept as is')
  })

  it('compares the new seed with the old one and goes back to it', async () => {
    answerJobs({ image: 'BBBB', meta: {}, verification: check('pass', true) })
    const store = await renderReview([seed('aaa', 'reject', '1', false)])
    await userEvent.click(screen.getByRole('button', { name: 'Before' }))
    await userEvent.click(screen.getByRole('button', { name: /Regenerate/ }))
    await userEvent.click(screen.getByRole('menuitem', { name: /Try again/ }))
    expect(await screen.findByText('· was 1')).toBeInTheDocument()
    // the original was shown: the new image takes its place
    expect(within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name: 'After' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: /^Bring back/ }))
    expect(screen.getByAltText('generated')).toHaveAttribute('src', 'data:image/jpeg;base64,AAAA')
    await waitFor(async () => expect((await store.all())[0].weather.seed).toBe(42))
  })

  it('clears reviewed images without asking and puts them back on undo', async () => {
    const store = await renderReview([seed('aaa', 'review', '1'), seed('bbb', 'reject', '2', false)])
    await userEvent.click(screen.getByRole('button', { name: /Keep as is/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Clear reviewed from this browser' }))
    await waitFor(async () => expect(await store.all()).toHaveLength(1))
    const note = (await within(screen.getByRole('region', { name: 'Notifications' })).findByText('Removed 1 reviewed image')).closest<HTMLElement>('.Toastify__toast')!
    await userEvent.click(within(note).getByRole('button', { name: 'Undo' }))
    await waitFor(async () => expect(await store.all()).toHaveLength(2))
    expect((await store.all()).find((i) => i.sourceName === 'bbb.jpg')?.decision).toBe('keep')
  })
})
