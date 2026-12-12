import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { json, verification } from '../../../shared/api/fakeServer'
import type { CvatRecord } from '../../../shared/lib/cvatExport'
import { CvatView } from './CvatView'

afterEach(() => vi.restoreAllMocks())

const record = (id: string, fields: Partial<CvatRecord> = {}): CvatRecord => ({
  id,
  sourceName: `${id}.jpg`,
  source: new Blob(['photo']),
  useDiffusion: true,
  weatherId: 'rain',
  weatherName: 'Rainy',
  weather: {
    cloudiness: 90,
    precipitation: 80,
    fog_density: 0,
    wetness: 80,
    snow: 0,
    sun_altitude_angle: 45,
    seed: 42,
    source_timeofday: 'auto',
  },
  labels: [{ box: [10, 10, 60, 50], category: 'car' }],
  edited: null,
  decision: 'keep',
  result: {
    image: 'AAAA',
    meta: {},
    verification: verification({
      objects: [{ index: 0, category: 'car', box: [10, 10, 60, 50], size: 'medium', kept: false, iou: null }],
    }),
  },
  ...fields,
})

// the CVAT routes of the backend; returns the bodies of the POSTs by route
function fakeCvat(login: () => Response, pull: (body: Record<string, unknown>) => Response = () => json({}, 404)) {
  const sent: Record<string, Record<string, unknown>> = {}
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const route = String(input).split(/\/api\/(?:cvat\/)?/)[1]
    if (init?.body) sent[route] = JSON.parse(String(init.body))
    if (route === 'config')
      return json({ default_url: 'https://app.cvat.ai', allowed_urls: ['https://app.cvat.ai', 'http://localhost:8080'] })
    if (route === 'auth-check') return login()
    if (route === 'projects') return json({ id: 42, name: 'Rain QC', url: 'https://app.cvat.ai/projects/42' }, 201)
    if (route === 'export-task')
      return json({ task_id: 99, task_url: 'https://app.cvat.ai/tasks/99', uploaded_images: 1, filenames: ['a_rain_s42.jpg'], shapes_total: 1, tags_total: 1 })
    if (route === 'pull') return pull(sent.pull)
    if (route === 'trainset') return new Response('zip')
    return json({ detail: 'not found' }, 404)
  })
  return sent
}
const loggedIn = () =>
  json({ cvat_url: 'https://app.cvat.ai', token: 'Token abc', user: { username: 'truong' }, projects: [] })

describe('CVAT page', () => {
  it('logs in, creates a project and sends the kept images that are not in CVAT yet', async () => {
    const sent = fakeCvat(loggedIn)
    const onPushed = vi.fn()
    render(
      <CvatView
        records={[
          record('a'),
          record('todo', { decision: null }),
          record('bad', { decision: 'dump' }),
          record('old', { pushed: { url: 'https://app.cvat.ai/tasks/1', at: '' } }),
        ]}
        onPushed={onPushed}
        onPulled={() => {}}
        onOpenReview={() => {}}
      />,
    )
    expect(screen.queryByText('bad.jpg')).toBeNull() // a dumped image cannot be sent
    expect(screen.getByRole('checkbox', { name: /^a\.jpg/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /^todo\.jpg/ })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /^old\.jpg/ })).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Send 1 image' })).toBeDisabled()

    await userEvent.click(screen.getByRole('button', { name: 'Password' }))
    await userEvent.type(screen.getByLabelText('Username'), 'truong')
    await userEvent.type(screen.getByLabelText('Your password'), 'pw-secret')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
    expect(await screen.findByText(/Logged in as/)).toHaveTextContent('truong')

    const project = screen.getByRole('region', { name: 'Project' })
    await userEvent.clear(within(project).getByLabelText('Or create one'))
    await userEvent.type(within(project).getByLabelText('Or create one'), 'Rain QC')
    await userEvent.click(within(project).getByRole('button', { name: 'Create project' }))
    expect(await within(project).findByRole('link')).toHaveAttribute('href', 'https://app.cvat.ai/projects/42')

    await userEvent.click(screen.getByRole('button', { name: 'Send 1 image' }))
    expect(await screen.findByRole('link', { name: /Open task #99/ })).toHaveAttribute('href', 'https://app.cvat.ai/tasks/99')
    expect([...onPushed.mock.calls[0][0]]).toMatchObject([
      ['a', { url: 'https://app.cvat.ai/tasks/99', taskId: 99, file: 'a_rain_s42.jpg' }],
    ])
    expect(sent['export-task']).toMatchObject({
      project_id: 42,
      token: 'Token abc',
      items: [{ filename: 'a_rain_s42.jpg', boxes: [{ qc_flag: 'yolo_lost' }] }],
    })
    // the password is used once, to get a token
    expect(JSON.stringify(sent['export-task'])).not.toContain('pw-secret')
  })

  it('shows why a login failed and lets the person try again', async () => {
    fakeCvat(() => json({ detail: 'CVAT authentication failed' }, 401))
    render(<CvatView records={[]} onPushed={() => {}} onPulled={() => {}} onOpenReview={() => {}} />)
    await userEvent.type(screen.getByLabelText('Personal access token'), 'nope')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('CVAT authentication failed')
    expect(screen.getByRole('button', { name: 'Log in' })).toBeEnabled()
  })

  it('gets the labels of finished jobs, and says what is waiting or failed', async () => {
    const boxes = [{ box: [10, 10, 70, 50], category: 'car' }]
    const frame = (filename: string, f: object) => ({ filename, reviewed: true, deleted: false, boxes, ...f })
    fakeCvat(loggedIn, (body) =>
      (body.task_ids as number[])[0] === 7
        ? json({
            tasks: [
              {
                task_id: 7,
                name: 't',
                frames: [frame('a.jpg', {}), frame('b.jpg', { deleted: true }), frame('c.jpg', { reviewed: false })],
              },
            ],
          })
        : json({ detail: 'gone' }, 404),
    )
    const onPulled = vi.fn()
    const pushed = (taskId: number, file: string, host = 'https://app.cvat.ai') => ({
      pushed: { url: `${host}/tasks/${taskId}`, at: '', taskId, file },
    })
    render(
      <CvatView
        records={[
          record('a', pushed(7, 'a.jpg')),
          record('b', pushed(7, 'b.jpg')),
          record('c', pushed(7, 'c.jpg')),
          record('d', pushed(8, 'd.jpg')),
          record('other', pushed(7, 'a.jpg', 'http://localhost:8080')), // another server's task 7
        ]}
        onPushed={() => {}}
        onPulled={onPulled}
        onOpenReview={() => {}}
      />,
    )
    await userEvent.type(screen.getByLabelText('Personal access token'), 'pat')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Get labels of 4 images' }))
    expect(await screen.findByText('2 images updated, 1 waiting for review in CVAT.')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Task #8: 404: gone')
    expect([...onPulled.mock.calls[0][0]]).toEqual([
      ['a', boxes],
      ['b', null],
    ])
  })

  it('sends the reviewed images for the training set, without a login', async () => {
    const sent = fakeCvat(loggedIn)
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }))
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    render(
      <CvatView
        records={[
          record('a', { decision: 'fixed', edited: [] }),
          record('todo', { decision: null }),
          record('bad', { decision: 'dump' }),
        ]}
        onPushed={() => {}}
        onPulled={() => {}}
        onOpenReview={() => {}}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Download 1 image (.zip)' }))
    await vi.waitFor(() => expect(sent.trainset).toBeDefined())
    expect(sent.trainset.items).toMatchObject([
      { name: 'a_rain_s42_a', photo: 'a', source: btoa('photo'), reviewed: [], rejected: false },
      { photo: 'bad', reviewed: null, rejected: true },
    ])
    expect((sent.trainset.items as { original: unknown[] }[])[0].original).toHaveLength(1)
  })
})
