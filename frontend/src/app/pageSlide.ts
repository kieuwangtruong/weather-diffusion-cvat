import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { prefersMotion } from '../shared/ui/motion/prefersMotion'
import type { View } from './routes'

// P2: pages sit in the menu's order; going down the menu the new page slides in from the right,
// going up from the left, and the page we left slides out the other way.
const ORDER: Record<View, number> = { single: 0, batch: 1, review: 2, cvat: 3 }
// views with a side column of their own; single and batch share theirs
const OWN_SIDE: ReadonlySet<View> = new Set(['review', 'cvat'])
const EASE_IN = 'cubic-bezier(0.2, 0.8, 0.2, 1)'
const IN_MS = 300
const OUT_MS = 110
const IN_DELAY = OUT_MS // the new page starts once the old one is gone: two pages never show at once

// The views stay mounted and only one is shown (`.view[data-view]`, `hidden` set by React).
// On a change the new view's columns slide in. The old view is kept on screen a moment
// (`.leaving` overrides its `hidden`, React's attribute is never touched): its columns are laid
// over the new ones' places and slide out. The top bar stays still (its title just changes and
// the Single / Batch pill slides, Layout.tsx). Single and batch share the settings column's look,
// so between them only the main column moves; to or from review and CVAT the settings column moves too.
// With reduced motion the change stays instant.
export function usePageSlide(shell: RefObject<HTMLElement | null>, view: View) {
  const last = useRef(view)
  // a hidden column forgets its scroll position: remember it, so the page that leaves slides out
  // as it was left
  const scrolls = useRef(new WeakMap<Element, number>())
  useEffect(() => {
    const box = shell.current
    if (!box) return
    const onScroll = (e: Event) => {
      const t = e.target
      if (t instanceof HTMLElement && t.matches('.view > .main, .view > .settings')) scrolls.current.set(t, t.scrollTop)
    }
    box.addEventListener('scroll', onScroll, true)
    return () => box.removeEventListener('scroll', onScroll, true)
  }, [shell])

  useLayoutEffect(() => {
    const prev = last.current
    last.current = view
    const box = shell.current
    if (prev === view || !box || !prefersMotion()) return
    const oldView = box.querySelector<HTMLElement>(`.view[data-view="${prev}"]`)
    const newView = box.querySelector<HTMLElement>(`.view[data-view="${view}"]`)
    if (!newView) return
    const forward = ORDER[view] > ORDER[prev]
    const names = OWN_SIDE.has(prev) || OWN_SIDE.has(view) ? ['main', 'settings'] : ['main']
    const column = (v: HTMLElement, name: string) => v.querySelector<HTMLElement>(`:scope > .${name}`)

    // the new columns' places, measured before their slide-in moves them
    const shellBox = box.getBoundingClientRect()
    const places = oldView
      ? names.map((name) => [column(oldView, name), column(newView, name)?.getBoundingClientRect()] as const)
      : []

    // what comes in: the main column's cards (not its top bar) and, with review, the settings
    const incoming = names.flatMap((name) => {
      const col = column(newView, name)
      if (!col) return []
      return name === 'main' ? [...col.children].filter((c) => !c.classList.contains('topbar')) : [col]
    })
    for (const el of incoming)
      el.animate?.(
        [
          { opacity: 0, transform: `translateX(${forward ? 28 : -28}px)` },
          { opacity: 1, transform: 'none' },
        ],
        { duration: IN_MS, delay: IN_DELAY, easing: EASE_IN, fill: 'backwards' },
      )

    if (!oldView) return
    oldView.classList.add('leaving')
    oldView.inert = true
    const moved: HTMLElement[] = []
    for (const [col, place] of places) {
      if (!col || !place) continue
      col.classList.add('leaving-col')
      Object.assign(col.style, {
        left: `${place.left - shellBox.left}px`,
        top: `${place.top - shellBox.top}px`,
        width: `${place.width}px`,
        height: `${place.height}px`,
      })
      col.scrollTop = scrolls.current.get(col) ?? 0
      moved.push(col)
    }
    const out = moved.map((col) =>
      col.animate?.(
        [
          { opacity: 1, transform: 'none' },
          { opacity: 0, transform: `translateX(${forward ? -20 : 20}px)` },
        ],
        { duration: OUT_MS, easing: 'ease-in', fill: 'forwards' },
      ),
    )
    const finish = () => {
      out.forEach((a) => a?.cancel())
      for (const col of moved) {
        col.classList.remove('leaving-col')
        Object.assign(col.style, { left: '', top: '', width: '', height: '' })
      }
      oldView.classList.remove('leaving')
      oldView.inert = false
    }
    const t = setTimeout(finish, OUT_MS + 20)
    return () => {
      clearTimeout(t)
      finish()
    }
  }, [shell, view])
}
