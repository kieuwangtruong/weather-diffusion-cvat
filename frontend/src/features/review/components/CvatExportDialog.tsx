import { useEffect, useState } from 'react'
import {
  checkCvatAuth,
  getCvatConfig,
  pushToCvat,
  type CvatAuthPayload,
  type CvatExportTaskResponse,
  type CvatProject,
} from '../../../shared/api/client'
import { buildCvatItems, exportCvatCocoZip, summarizeCvatFlags } from '../../../shared/lib/cvatExport'
import { Dialog } from '../../../shared/ui/dialog/Dialog'
import { DownloadIcon } from '../../../shared/ui/icons/icons'
import type { ReviewItem } from '../model/review'

type AuthMode = 'token' | 'password' | 'server'
type ScopeMode = 'kept_fixed' | 'all_active'

function toSourceRecords(items: ReviewItem[]) {
  return items.map((i) => ({
    sourceName: i.sourceName,
    weatherId: i.weatherId,
    seed: i.weather.seed,
    labels: i.labels,
    edited: i.edited,
    decision: i.decision,
    result: i.result,
  }))
}

export function CvatExportDialog({
  items,
  onClose,
}: {
  items: ReviewItem[]
  onClose: () => void
}) {
  const keptFixed = items.filter((i) => i.decision === 'keep' || i.decision === 'fixed')
  const allActive = items.filter((i) => i.decision !== 'dump')
  const [scope, setScope] = useState<ScopeMode>(keptFixed.length > 0 ? 'kept_fixed' : 'all_active')

  const [cvatUrl, setCvatUrl] = useState('https://app.cvat.ai')
  const [serverConfigured, setServerConfigured] = useState(false)
  const [authMode, setAuthMode] = useState<AuthMode>('token')
  const [token, setToken] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')

  const [authBusy, setAuthBusy] = useState(false)
  const [connectedUser, setConnectedUser] = useState<string | null>(null)
  const [projects, setProjects] = useState<CvatProject[]>([])
  const [projectChoice, setProjectChoice] = useState<string>('new')
  const [projectName, setProjectName] = useState('WeatherGen QC')
  const [taskName, setTaskName] = useState(
    () => `WeatherGen Batch ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
  )

  const [pushBusy, setPushBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pushed, setPushed] = useState<CvatExportTaskResponse | null>(null)

  useEffect(() => {
    let alive = true
    getCvatConfig()
      .then((cfg) => {
        if (!alive) return
        if (cfg.default_url) setCvatUrl(cfg.default_url)
        setServerConfigured(cfg.server_auth_configured)
      })
      .catch(() => {
        /* fallback to default https://app.cvat.ai */
      })
    return () => {
      alive = false
    }
  }, [])

  const selectedItems = scope === 'kept_fixed' ? keptFixed : allActive
  const cvatItems = buildCvatItems(toSourceRecords(selectedItems))
  const flags = summarizeCvatFlags(cvatItems)

  function buildAuth(): CvatAuthPayload {
    if (authMode === 'server') return { cvat_url: cvatUrl, use_server_auth: true }
    if (authMode === 'password') return { cvat_url: cvatUrl, username: username.trim(), password }
    return { cvat_url: cvatUrl, token: token.trim() }
  }

  async function onVerifyLogin() {
    setAuthBusy(true)
    setError(null)
    try {
      const res = await checkCvatAuth(buildAuth())
      setCvatUrl(res.cvat_url)
      setConnectedUser(res.user.username ?? 'authenticated')
      setProjects(res.projects)
      setProjectChoice((prev) =>
        prev !== 'new' && res.projects.some((p) => String(p.id) === prev) ? prev : 'new',
      )
    } catch (e) {
      setConnectedUser(null)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setAuthBusy(false)
    }
  }

  async function onPush() {
    if (cvatItems.length === 0) return
    setPushBusy(true)
    setError(null)
    setPushed(null)
    try {
      const projectId = projectChoice === 'new' ? undefined : Number(projectChoice)
      const res = await pushToCvat({
        ...buildAuth(),
        ...(projectId ? { project_id: projectId } : {}),
        project_name: projectName.trim() || 'WeatherGen QC',
        task_name: taskName.trim() || 'WeatherGen Review Batch',
        image_quality: 92,
        items: cvatItems,
      })
      setPushed(res)
      if (res.username) setConnectedUser(res.username)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setPushBusy(false)
    }
  }

  function onDownloadCocoZip() {
    if (cvatItems.length === 0) return
    const bytes = exportCvatCocoZip(cvatItems)
    const blob = new Blob([bytes as BlobPart], { type: 'application/zip' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'weathergen-cvat-coco.zip'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const canAuth =
    authMode === 'server' ||
    (authMode === 'token' && token.trim().length > 0) ||
    (authMode === 'password' && username.trim().length > 0 && password.length > 0)

  return (
    <Dialog
      label="Push to CVAT Online"
      className="card cvat-dialog"
      onClose={onClose}
      head={
        <div className="cvat-dialog-head">
          <div>
            <h2>Export to CVAT Online</h2>
            <p className="muted small">
              Creates a CVAT project/task with YOLO <code>yolo_lost</code> &amp; <code>yolo_invented</code> QC flags.
            </p>
          </div>
          <button type="button" className="secondary" onClick={onClose}>
            Close
          </button>
        </div>
      }
    >
      <div className="cvat-form">
        <section className="cvat-section">
          <div className="cvat-scope-row">
            <label className="cvat-field">
              <span>Images to export</span>
              <select value={scope} onChange={(e) => setScope(e.target.value as ScopeMode)}>
                <option value="kept_fixed" disabled={keptFixed.length === 0}>
                  Kept &amp; fixed only ({keptFixed.length})
                </option>
                <option value="all_active" disabled={allActive.length === 0}>
                  All non-dumped images ({allActive.length})
                </option>
              </select>
            </label>
            <div className="cvat-qc-summary" aria-label="QC summary">
              <span className="kept">{flags.ok} ok</span>
              <span className="lost">{flags.yolo_lost} yolo_lost</span>
              <span className="invented">{flags.yolo_invented} yolo_invented</span>
            </div>
          </div>
        </section>

        <section className="cvat-section">
          <label className="cvat-field">
            <span>CVAT server URL</span>
            <input
              type="url"
              value={cvatUrl}
              onChange={(e) => setCvatUrl(e.target.value)}
              placeholder="https://app.cvat.ai"
            />
          </label>

          <div className="cvat-auth-tabs" role="group" aria-label="CVAT authentication method">
            <button
              type="button"
              className={authMode === 'token' ? 'primary' : 'secondary'}
              onClick={() => setAuthMode('token')}
            >
              Personal Access Token (GitHub / SSO)
            </button>
            <button
              type="button"
              className={authMode === 'password' ? 'primary' : 'secondary'}
              onClick={() => setAuthMode('password')}
            >
              Username &amp; Password
            </button>
            {serverConfigured && (
              <button
                type="button"
                className={authMode === 'server' ? 'primary' : 'secondary'}
                onClick={() => setAuthMode('server')}
              >
                Use server token
              </button>
            )}
          </div>

          {authMode === 'token' && (
            <label className="cvat-field">
              <span>
                Personal Access Token (from{' '}
                <a href={`${cvatUrl.replace(/\/$/, '')}/profile`} target="_blank" rel="noreferrer">
                  {cvatUrl.replace(/\/$/, '')}/profile
                </a>
                )
              </span>
              <input
                type="password"
                data-autofocus
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="Paste CVAT API token (never saved to GitHub or disk)"
                autoComplete="off"
              />
            </label>
          )}

          {authMode === 'password' && (
            <div className="cvat-two-col">
              <label className="cvat-field">
                <span>CVAT username</span>
                <input
                  type="text"
                  data-autofocus
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                />
              </label>
              <label className="cvat-field">
                <span>Password</span>
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                />
              </label>
            </div>
          )}

          {authMode === 'server' && (
            <p className="muted small">
              Uses the server-side CVAT secret configured on the Modal backend.
            </p>
          )}

          <div className="cvat-verify-row">
            <button
              type="button"
              className="secondary"
              disabled={!canAuth || authBusy}
              onClick={onVerifyLogin}
            >
              {authBusy ? 'Checking CVAT…' : 'Verify CVAT login'}
            </button>
            {connectedUser && (
              <span className="cvat-connected" role="status">
                Connected as <b>{connectedUser}</b>
              </span>
            )}
          </div>
        </section>

        <section className="cvat-section">
          <label className="cvat-field">
            <span>CVAT Project</span>
            <select value={projectChoice} onChange={(e) => setProjectChoice(e.target.value)}>
              <option value="new">+ Create new project</option>
              {projects.map((p) => (
                <option key={p.id} value={String(p.id)}>
                  Reuse #{p.id}: {p.name}
                </option>
              ))}
            </select>
          </label>

          {projectChoice === 'new' && (
            <label className="cvat-field">
              <span>New project name</span>
              <input
                type="text"
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
              />
            </label>
          )}

          <label className="cvat-field">
            <span>Task name</span>
            <input type="text" value={taskName} onChange={(e) => setTaskName(e.target.value)} />
          </label>
        </section>

        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}

        {pushed && (
          <section className="cvat-success" role="status">
            <p>
              Uploaded <b>{pushed.uploaded_images}</b> image(s) · <b>{pushed.shapes_total}</b> boxes (
              {pushed.qc_counts.ok} ok, {pushed.qc_counts.yolo_lost} lost, {pushed.qc_counts.yolo_invented} new)
            </p>
            <div className="cvat-links">
              <a href={pushed.task_url} target="_blank" rel="noreferrer" className="primary">
                Open Task #{pushed.task_id} in CVAT
              </a>
              <a href={pushed.project_url} target="_blank" rel="noreferrer" className="secondary">
                Open Project #{pushed.project_id}
              </a>
            </div>
          </section>
        )}

        <div className="cvat-actions">
          <button
            type="button"
            className="secondary"
            disabled={cvatItems.length === 0}
            onClick={onDownloadCocoZip}
          >
            <DownloadIcon /> Backup COCO 1.0 (.zip)
          </button>
          <button
            type="button"
            className="primary"
            disabled={!canAuth || cvatItems.length === 0 || pushBusy}
            onClick={onPush}
          >
            {pushBusy ? 'Uploading to CVAT…' : `Push ${cvatItems.length} image(s) to CVAT`}
          </button>
        </div>
      </div>
    </Dialog>
  )
}
