// @vitest-environment happy-dom
import {act, render, screen, waitFor} from '@testing-library/react'
import {afterEach, beforeEach, expect, it, vi} from 'vitest'
import {AppRuntimeProvider} from '@/extensions/AppRuntimeProvider.js'
import type {DynamicExtensionsOptions} from '@/extensions/dynamicExtensions.js'
import {getStartupTimeline, resetStartupTimeline} from '@/utils/startupTimeline.js'
import {useAppRuntime} from '@/extensions/runtimeContext.js'
import {defineFacet, type AppExtension, type FacetResolveContext, type FacetRuntime} from '@/facets/facet.js'

const host = vi.hoisted(() => ({
  repo: {activeWorkspaceId: 'ws', setFacetRuntime: vi.fn<(runtime: FacetRuntime) => void>()},
  generation: 'initial',
  overrides: new Map<string, boolean>(),
  staticExtensions: [] as AppExtension[],
  load: vi.fn<(context: FacetResolveContext, options: DynamicExtensionsOptions) => Promise<AppExtension>>(),
  ensureUtilitiesCss: vi.fn<() => Promise<void>>(),
}))

vi.mock('@/context/repo.js', () => ({useRepo: () => host.repo}))
vi.mock('@/extensions/useOverrides.js', () => ({
  useOverrides: () => ({overrides: host.overrides, generation: host.generation}),
}))
vi.mock('@/extensions/staticAppExtensions.js', () => ({staticAppExtensions: () => host.staticExtensions}))
vi.mock('@/extensions/dynamicExtensions.js', () => ({
  dynamicExtensionsExtension: (options: DynamicExtensionsOptions) => (context: FacetResolveContext) => host.load(context, options),
}))
vi.mock('@/extensions/extensionUtilitiesCss.js', () => ({ensureExtensionUtilitiesCss: host.ensureUtilitiesCss}))
vi.mock('@/shortcuts/HotkeyReconciler.js', () => ({HotkeyReconciler: () => null}))

const labels = defineFacet<string>({id: 'test.tab-runtime-labels'})

function RuntimeReader() {
  const runtime = useAppRuntime()
  return <output>{runtime.read(labels).join(', ')}</output>
}

const view = () => <AppRuntimeProvider safeMode={false}><RuntimeReader/></AppRuntimeProvider>

afterEach(() => {
  resetStartupTimeline()
  vi.unstubAllGlobals()
})

beforeEach(() => {
  resetStartupTimeline()
  host.generation = 'initial'
  host.repo.setFacetRuntime.mockClear()
  host.load.mockReset()
  host.ensureUtilitiesCss.mockReset().mockResolvedValue()
})

it('installs the static runtime on mount and replaces it when extensions resolve', async () => {
  let finishLoad!: (extension: AppExtension) => void
  const firstLoad = new Promise<AppExtension>(resolve => { finishLoad = resolve })
  host.staticExtensions = [labels.of('static')]
  host.load.mockReturnValueOnce(firstLoad)
  const installed = () => host.repo.setFacetRuntime.mock.calls.map(([runtime]) => runtime.read(labels))

  const {rerender} = render(view())
  expect(screen.getByRole('status')).toHaveTextContent('static')
  expect(installed()).toEqual([['static']])

  await act(async () => { finishLoad(labels.of('loaded')) })
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('static, loaded'))
  expect(installed()).toEqual([['static'], ['static', 'loaded']])

  host.generation = 'refresh'
  host.load.mockImplementationOnce(async context => labels.of(String(context.generation)))
  rerender(view())
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('static, refresh'))
  expect(installed()).toEqual([['static'], ['static', 'loaded'], ['static', 'refresh']])
})

it('loads the utilities stylesheet for the first extension that loads, and shows that one only once it is there', async () => {
  let cssArrives!: () => void
  host.ensureUtilitiesCss.mockReturnValue(new Promise(resolve => { cssArrives = resolve }))
  host.staticExtensions = [labels.of('static')]

  host.load.mockResolvedValueOnce(labels.of('shells only'))
  const {rerender} = render(view())
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('static, shells only'))
  expect(host.ensureUtilitiesCss).not.toHaveBeenCalled()

  host.generation = 'enabled'
  host.load.mockImplementationOnce(async (_context, options) => {
    options.onBlockLoaded?.('extension-block')
    return labels.of('enabled')
  })
  rerender(view())
  await waitFor(() => expect(host.ensureUtilitiesCss).toHaveBeenCalled())
  await act(async () => { await new Promise(resolve => setTimeout(resolve)) })
  expect(screen.getByRole('status')).toHaveTextContent('static, shells only')

  await act(async () => { cssArrives() })
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('static, enabled'))
})

it('stamps extensionsApplied for the first resolved runtime, not for the base publish', async () => {
  const frames: FrameRequestCallback[] = []
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
  const paint = () => { for (let frame = 0; frame < 2; frame++) frames.splice(0).forEach(callback => callback(0)) }
  let finishLoad!: (extension: AppExtension) => void
  host.staticExtensions = [labels.of('static')]
  host.load.mockReturnValueOnce(new Promise<AppExtension>(resolve => { finishLoad = resolve }))
  const stamped = () => getStartupTimeline().marks.extensionsApplied

  render(view())
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('static'))
  paint()
  expect(stamped()).toBeUndefined()

  await act(async () => { finishLoad(labels.of('loaded')) })
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('static, loaded'))
  paint()
  expect(stamped()).toBeDefined()
})

it('stamps extensionsApplied when there is nothing to load', async () => {
  host.staticExtensions = [labels.of('static')]
  host.load.mockResolvedValueOnce([])
  render(view())
  await waitFor(() => expect(getStartupTimeline().marks.extensionsApplied).toBeDefined())
})
