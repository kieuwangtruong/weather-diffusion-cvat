// The app's routes, as data: hash URLs (#/, #/batch, #/batch/:key, #/review, #/review/:id, #/cvat).
// Hash URLs need no server rewrite on Vercel, and the old #batch / #review links still work
// (the hash router reads them as /batch and /review).
export type View = 'single' | 'batch' | 'review' | 'cvat'

export const PATHS: Record<View, string> = { single: '/', batch: '/batch', review: '/review', cvat: '/cvat' }

// the id names the view, a ":" part is an item in it; any other URL goes to single
export const ROUTES = [
  { id: 'single', path: '/' },
  { id: 'batch', path: '/batch' },
  { id: 'batch:item', path: '/batch/:key' },
  { id: 'review', path: '/review' },
  { id: 'review:item', path: '/review/:id' },
  { id: 'cvat', path: '/cvat' },
]

export const viewOf = (routeId: string | undefined): View | null => {
  const v = routeId?.split(':')[0]
  return v && v in PATHS ? (v as View) : null
}

export const batchItemPath = (key: string) => `${PATHS.batch}/${encodeURIComponent(key)}`
export const reviewItemPath = (id: string) => `${PATHS.review}/${encodeURIComponent(id)}`
