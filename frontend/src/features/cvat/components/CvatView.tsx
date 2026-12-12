import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import {
  buildTrainset,
  createCvatProject,
  cvatCocoZip,
  cvatLogin,
  getCvatConfig,
  pullFromCvat,
  pushToCvat,
  type CvatProject,
  type CvatPushResult,
  type LabeledBox,
} from '../../../shared/api/client'
import { CVAT_MAX_IMAGES, cvatCounts, cvatItem, type CvatPushed, type CvatRecord } from '../../../shared/lib/cvatExport'
import { trainsetItem } from '../../../shared/lib/trainsetItems'
import { DownloadIcon } from '../../../shared/ui/icons/icons'
import '../cvat.css'

type Session = { url: string; token: string; username: string }

const kept = (r: CvatRecord) => r.decision === 'keep' || r.decision === 'fixed'
// id of a sent image -> where it went; id -> its labels in CVAT (null: deleted there)
type Pushed = ReadonlyMap<string, CvatPushed>
type Pulled = ReadonlyMap<string, LabeledBox[] | null>

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const CALLS = { keep: 'Kept', fixed: 'Labels fixed', dump: 'Dumped' } as const

// Push the images saved in the review queue to CVAT: log in, pick or create a project, choose
// the images, push. What YOLO lost or newly found becomes tags on the frames in CVAT.
// The login lives in this component only: a reload forgets it, and a password is swapped for a
// token at once.
export function CvatView({
  records,
  onPushed,
  onPulled,
  onOpenReview,
}: {
  records: CvatRecord[]
  onPushed: (pushed: Pushed) => void
  onPulled: (labels: Pulled) => void
  onOpenReview: () => void
}) {
  const [session, setSession] = useState<Session | null>(null)
  const [projects, setProjects] = useState<CvatProject[]>([])
  const [projectId, setProjectId] = useState<number | null>(null)
  // the images ticked by hand; the others follow the default (kept and not in CVAT yet)
  const [ticks, setTicks] = useState<ReadonlyMap<string, boolean>>(new Map())

  const usable = records.filter((r) => r.decision !== 'dump')
  const ticked = (r: CvatRecord) => ticks.get(r.id) ?? (kept(r) && !r.pushed)
  const chosen = usable.filter(ticked)
  const tickAll = (on: (r: CvatRecord) => boolean) => setTicks(new Map(usable.map((r) => [r.id, on(r)])))
  const project = projects.find((p) => p.id === projectId) ?? null

  function logOut() {
    setSession(null)
    setProjects([])
    setProjectId(null)
  }

  return (
    <>
      <main className="main">
        <header className="topbar">
          <h1>Send to CVAT</h1>
        </header>
        <section className="card" aria-label="Images">
          <div className="cvat-head">
            <h3>
              Saved images · {chosen.length} of {usable.length} chosen
            </h3>
            <div className="cvat-row">
              <button type="button" className="secondary" disabled={!usable.length} onClick={() => tickAll(() => true)}>
                All
              </button>
              <button type="button" className="secondary" disabled={!usable.some(kept)} onClick={() => tickAll(kept)}>
                Only kept
              </button>
              <button type="button" className="secondary" disabled={!chosen.length} onClick={() => tickAll(() => false)}>
                None
              </button>
            </div>
          </div>
          {usable.length === 0 ? (
            <div className="empty">
              <p>No saved images yet. Send results to the review queue first.</p>
              <button type="button" className="secondary" onClick={onOpenReview}>
                Open the review queue
              </button>
            </div>
          ) : (
            <ul className="cvat-grid">
              {usable.map((r) => (
                <ImageTile
                  key={r.id}
                  record={r}
                  checked={ticked(r)}
                  onChange={(on) => setTicks(new Map(ticks).set(r.id, on))}
                />
              ))}
            </ul>
          )}
        </section>
      </main>
      <aside className="settings">
        <Step n={1} title="Log in to CVAT">
          {session ? (
            <div className="cvat-row">
              <p role="status">
                Logged in as <b>{session.username}</b>
                <br />
                <span className="muted small">{session.url}</span>
              </p>
              <button type="button" className="secondary" onClick={logOut}>
                Log out
              </button>
            </div>
          ) : (
            <LoginForm
              onLogin={(next, list) => {
                setSession(next)
                setProjects(list)
              }}
            />
          )}
        </Step>
        <Step n={2} title="Project">
          {session ? (
            <ProjectPicker
              session={session}
              projects={projects}
              project={project}
              onPick={setProjectId}
              onCreated={(p) => {
                setProjects([p, ...projects])
                setProjectId(p.id)
              }}
            />
          ) : (
            <p className="muted small">Log in to see your projects or create one.</p>
          )}
        </Step>
        <Step n={3} title="Send">
          <SendForm
            session={session}
            project={project}
            chosen={chosen}
            onPushed={(pushed) => {
              // sent images go back to the default: not ticked, so they are not sent twice
              setTicks(new Map([...ticks].filter(([id]) => !pushed.has(id))))
              onPushed(pushed)
            }}
          />
        </Step>
        <Step n={4} title="Get the fixed labels">
          <PullForm session={session} records={records} onPulled={onPulled} />
        </Step>
        <Step n={5} title="Training set">
          <TrainsetForm records={records} />
        </Step>
      </aside>
    </>
  )
}

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="card cvat-step" aria-label={title}>
      <h3>
        {n}. {title}
      </h3>
      {children}
    </section>
  )
}

function ImageTile({
  record,
  checked,
  onChange,
}: {
  record: CvatRecord
  checked: boolean
  onChange: (on: boolean) => void
}) {
  const counts = cvatCounts([record])
  return (
    <li className={`cvat-tile${checked ? ' on' : ''}`}>
      <label>
        <img src={`data:image/jpeg;base64,${record.result.image}`} alt="" loading="lazy" />
        <span className="cvat-tile-name">
          <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
          <span title={record.sourceName}>{record.sourceName}</span>
        </span>
      </label>
      <p className="muted small">
        {record.weatherName} · {record.decision ? CALLS[record.decision] : 'Not reviewed'}
      </p>
      <p className="cvat-flags">
        {counts.yolo_lost > 0 && <span className="lost">{counts.yolo_lost} lost</span>}
        {counts.yolo_invented > 0 && <span className="new">{counts.yolo_invented} new</span>}
        {record.pushed && (
          <a href={record.pushed.url} target="_blank" rel="noreferrer">
            In CVAT
          </a>
        )}
      </p>
    </li>
  )
}

function LoginForm({ onLogin }: { onLogin: (session: Session, projects: CvatProject[]) => void }) {
  const [urls, setUrls] = useState(['https://app.cvat.ai'])
  const [url, setUrl] = useState('https://app.cvat.ai')
  const [way, setWay] = useState<'token' | 'password'>('token')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    getCvatConfig()
      .then((c) => {
        if (!alive) return
        setUrls(c.allowed_urls)
        setUrl(c.default_url)
      })
      .catch((e) => {
        if (alive) setError(`The CVAT service does not answer: ${message(e)}`)
      })
    return () => {
      alive = false
    }
  }, [])

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const text = (name: string) => String(form.get(name) ?? '')
    setBusy(true)
    setError(null)
    try {
      const res = await cvatLogin({
        cvat_url: url,
        ...(way === 'token'
          ? { token: text('token').trim() }
          : { username: text('username').trim(), password: text('password') }),
      })
      onLogin({ url: res.cvat_url, token: res.token, username: res.user.username ?? 'CVAT user' }, res.projects)
    } catch (err) {
      setError(message(err))
      setBusy(false)
    }
  }

  return (
    <form className="cvat-form" onSubmit={submit}>
      <label>
        Server
        <select value={url} onChange={(e) => setUrl(e.target.value)}>
          {urls.map((u) => (
            <option key={u}>{u}</option>
          ))}
        </select>
      </label>
      <div className="mode-switch" role="group" aria-label="How to log in">
        <button type="button" aria-pressed={way === 'token'} onClick={() => setWay('token')}>
          Token
        </button>
        <button type="button" aria-pressed={way === 'password'} onClick={() => setWay('password')}>
          Password
        </button>
      </div>
      {way === 'token' ? (
        <>
          <label>
            Personal access token
            <input key="token" name="token" type="password" required autoComplete="off" />
          </label>
          <p className="muted small">
            Signed up with Google or GitHub? Use a token with write access from{' '}
            <a href={`${url}/profile`} target="_blank" rel="noreferrer">
              your CVAT profile
            </a>
            .
          </p>
        </>
      ) : (
        <>
          <label>
            Username
            <input key="username" name="username" required autoComplete="username" />
          </label>
          <label>
            Your password
            <input key="password" name="password" type="password" required autoComplete="current-password" />
          </label>
        </>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <button type="submit" className="primary" disabled={busy}>
        {busy ? 'Logging in…' : 'Log in'}
      </button>
    </form>
  )
}

function ProjectPicker({
  session,
  projects,
  project,
  onPick,
  onCreated,
}: {
  session: Session
  projects: CvatProject[]
  project: CvatProject | null
  onPick: (id: number | null) => void
  onCreated: (project: CvatProject) => void
}) {
  const [name, setName] = useState('WeatherGen QC')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function create(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      onCreated(await createCvatProject({ cvat_url: session.url, token: session.token, name: name.trim() }))
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cvat-form">
      <label>
        Use a project
        <select value={project?.id ?? ''} onChange={(e) => onPick(e.target.value ? Number(e.target.value) : null)}>
          <option value="">Choose…</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              #{p.id} {p.name}
            </option>
          ))}
        </select>
      </label>
      {project ? (
        <a href={project.url} target="_blank" rel="noreferrer">
          Open project #{project.id} in CVAT
        </a>
      ) : (
        <form className="cvat-form" onSubmit={create}>
          <label>
            Or create one
            <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={256} />
          </label>
          <p className="muted small">With the BDD100K labels and the two YOLO tags (lost, new).</p>
          <button type="submit" className="secondary" disabled={busy || !name.trim()}>
            {busy ? 'Creating…' : 'Create project'}
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  )
}

function SendForm({
  session,
  project,
  chosen,
  onPushed,
}: {
  session: Session | null
  project: CvatProject | null
  chosen: CvatRecord[]
  onPushed: (pushed: Pushed) => void
}) {
  const [task, setTask] = useState(() => `WeatherGen ${new Date().toISOString().slice(0, 10)}`)
  const [busy, setBusy] = useState<'push' | 'zip' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<CvatPushResult | null>(null)
  const counts = cvatCounts(chosen)
  const tooMany = chosen.length > CVAT_MAX_IMAGES

  async function run(what: 'push' | 'zip', work: () => Promise<void>) {
    setBusy(what)
    setError(null)
    try {
      await work()
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(null)
    }
  }

  const push = () =>
    run('push', async () => {
      if (!session || !project) return
      setDone(null)
      const res = await pushToCvat({
        cvat_url: session.url,
        token: session.token,
        project_id: project.id,
        task_name: task.trim(),
        items: chosen.map(cvatItem),
      })
      setDone(res)
      const to = { url: res.task_url, at: new Date().toISOString(), taskId: res.task_id }
      onPushed(new Map(chosen.map((r, k) => [r.id, { ...to, file: res.filenames[k] }])))
    })

  const download = () =>
    run('zip', async () => {
      save(await cvatCocoZip(chosen.map(cvatItem)), 'weathergen-cvat-coco.zip')
    })

  return (
    <div className="cvat-form">
      <label>
        Task name
        <input value={task} onChange={(e) => setTask(e.target.value)} maxLength={256} />
      </label>
      <p className="cvat-flags" aria-label="Boxes to send">
        <span>{counts.ok} ok</span>
        <span className="lost">{counts.yolo_lost} lost</span>
        <span className="new">{counts.yolo_invented} new</span>
        <span>{counts.unchecked} unchecked</span>
      </p>
      {tooMany && (
        <p className="error">
          At most {CVAT_MAX_IMAGES} images per push; {chosen.length} are chosen.
        </p>
      )}
      <button
        type="button"
        className="primary"
        disabled={!session || !project || !task.trim() || !chosen.length || tooMany || busy !== null}
        onClick={push}
      >
        {busy === 'push' ? 'Sending to CVAT…' : `Send ${chosen.length} image${chosen.length === 1 ? '' : 's'}`}
      </button>
      <button
        type="button"
        className="secondary"
        disabled={!chosen.length || tooMany || busy !== null}
        onClick={download}
      >
        <DownloadIcon /> Download as COCO (.zip)
      </button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {done && (
        <p role="status">
          Images: {done.uploaded_images}, boxes: {done.shapes_total}, tags: {done.tags_total}.{' '}
          <a href={done.task_url} target="_blank" rel="noreferrer">
            Open task #{done.task_id} in CVAT
          </a>
        </p>
      )}
    </div>
  )
}

const images = (n: number) => `${n} image${n === 1 ? '' : 's'}`

// Read back what the reviewers did in CVAT, for the images sent from here to this server.
function PullForm({
  session,
  records,
  onPulled,
}: {
  session: Session | null
  records: CvatRecord[]
  onPulled: (labels: Pulled) => void
}) {
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const [done, setDone] = useState<string | null>(null)
  const sent = records.filter((r) => session && r.pushed?.taskId && r.pushed.url.startsWith(`${session.url}/`))

  async function pull() {
    if (!session) return
    setBusy(true)
    setErrors([])
    setDone(null)
    const labels = new Map<string, LabeledBox[] | null>()
    const failed: string[] = []
    let waiting = 0
    for (const taskId of new Set(sent.map((r) => r.pushed!.taskId!))) {
      try {
        const task = await pullFromCvat({ cvat_url: session.url, token: session.token }, taskId)
        const frames = new Map(task.frames.map((f) => [f.filename, f]))
        for (const r of sent.filter((x) => x.pushed!.taskId === taskId)) {
          const frame = frames.get(r.pushed!.file ?? '')
          if (frame?.reviewed) labels.set(r.id, frame.deleted ? null : frame.boxes)
          else waiting++
        }
      } catch (err) {
        failed.push(`Task #${taskId}: ${message(err)}`)
      }
    }
    onPulled(labels)
    setErrors(failed)
    setDone(`${images(labels.size)} updated` + (waiting ? `, ${waiting} waiting for review in CVAT.` : '.'))
    setBusy(false)
  }

  return (
    <div className="cvat-form">
      <p className="muted small">
        Only jobs set to Completed in CVAT count. Their labels replace the ones here; an image deleted in CVAT becomes
        dumped.
      </p>
      <button type="button" className="secondary" disabled={!sent.length || busy} onClick={pull}>
        {busy ? 'Reading CVAT…' : `Get labels of ${images(sent.length)}`}
      </button>
      {errors.map((e) => (
        <p key={e} role="alert" className="error">
          {e}
        </p>
      ))}
      {done && <p role="status">{done}</p>}
    </div>
  )
}

function TrainsetForm({ records }: { records: CvatRecord[] }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const reviewed = records.filter((r) => r.decision)
  const usable = reviewed.filter(kept).length

  async function download() {
    setBusy(true)
    setError(null)
    try {
      save(await buildTrainset(await Promise.all(reviewed.map(trainsetItem))), 'weathergen-trainset.zip')
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cvat-form">
      <p className="muted small">
        All reviewed images: before/after pairs to train the weather change, and YOLO labels. Dumped images are kept
        apart.
      </p>
      <button type="button" className="secondary" disabled={!usable || busy} onClick={download}>
        <DownloadIcon /> {busy ? 'Building…' : `Download ${images(usable)} (.zip)`}
      </button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </div>
  )
}
