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
  weatherId: 'rain',
  weatherName: 'Rainy',
  seed: 42,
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
function fakeCvat(login: () => Response) {
  const sent: Record<string, Record<string, unknown>> = {}
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const route = String(input).split('/api/cvat/')[1]
    if (init?.body) sent[route] = JSON.parse(String(init.body))
    if (route === 'config')
      return json({ default_url: 'https://app.cvat.ai', allowed_urls: ['https://app.cvat.ai', 'http://localhost:8080'] })
    if (route === 'auth-check') return login()
    if (route === 'projects') return json({ id: 42, name: 'Rain QC', url: 'https://app.cvat.ai/projects/42' }, 201)
    if (route === 'export-task')
      return json({ task_id: 99, task_url: 'https://app.cvat.ai/tasks/99', uploaded_images: 1, shapes_total: 1, tags_total: 1 })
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
    expect(onPushed).toHaveBeenCalledWith(['a'], 'https://app.cvat.ai/tasks/99')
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
    render(<CvatView records={[]} onPushed={() => {}} onOpenReview={() => {}} />)
    await userEvent.type(screen.getByLabelText('Personal access token'), 'nope')
    await userEvent.click(screen.getByRole('button', { name: 'Log in' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('CVAT authentication failed')
    expect(screen.getByRole('button', { name: 'Log in' })).toBeEnabled()
  })
})
