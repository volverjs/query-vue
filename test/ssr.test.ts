// @vitest-environment node
import type { Pinia } from 'pinia'
import { HttpClient, RepositoryHttp } from '@volverjs/data'
import { createPinia, defineStore } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSSRApp, defineAsyncComponent, effectScope, h, onServerPrefetch, ref } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { defineStoreRepository, dehydrateState } from '../src/index'
import { manualRepository, readyRepository, resumePinia } from './utils'

type Row = { id: number | string, name: string }
type UseStore = ReturnType<typeof defineStoreRepository<Row>>
type ReadOptions = Parameters<ReturnType<UseStore>['read']>[1]

const HOUR = 60 * 60 * 1000
const rows: Row[] = [{ id: 1, name: 'one' }, { id: 'two', name: 'two' }]

/** Renders one page that reads the store, like a server does for a request. */
async function renderPage(useStore: UseStore, options?: ReadOptions, pinia = createPinia()) {
    const app = createSSRApp({
        async setup() {
            const users = useStore().read({ a: 1 }, options)
            await users
            return () => h('p', users.data.value.map(row => row.name).join())
        },
    })
    return { html: await renderToString(app.use(pinia)), pinia }
}

/** Reads like a component does: the scope is its lifetime. */
function readInScope(store: ReturnType<UseStore>, options?: ReadOptions, params: Record<string, unknown> = { a: 1 }) {
    const scope = effectScope()
    return { ...scope.run(() => store.read(params, options))!, unmount: () => scope.stop() }
}

describe('server state', () => {
    // Pinia warns in development when a store is created outside an app.
    beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    it('resumes a read in the first tick without a request', async () => {
        const { repository, request } = readyRepository(rows, { total: 2 })
        const useStore = defineStoreRepository(repository, 'users')
        const { html, pinia } = await renderPage(useStore)
        expect(html).toBe('<p>one,two</p>')

        const store = useStore(resumePinia(pinia))
        const users = readInScope(store)
        expect(users.status.value).toBe('success')
        expect(users.data.value).toEqual(rows)
        expect(users.metadata.value).toEqual({ total: 2 })
        expect(users.query.value?.params).toEqual({ a: 1 })
        expect(request).toHaveBeenCalledTimes(1)
        // numeric and string keys keep their type
        expect(store.getItemByKey(1).value?.name).toBe('one')
        expect(store.getItemByKey('1').value).toBeUndefined()
        expect(store.getItemByKey('two').value?.name).toBe('two')
    })

    it.each([
        { keyProperty: 'name' as const },
        { keyProperty: (row: Row) => row.name },
        { keyProperty: { name: 'name', get: (row: Row) => row.name } },
    ])('resumes items with a custom key %#', async (options) => {
        const { repository, request } = readyRepository(rows)
        const useStore = defineStoreRepository(repository, 'users', options)
        const store = useStore(resumePinia((await renderPage(useStore)).pinia))
        expect(readInScope(store).data.value).toEqual(rows)
        expect(store.getItemByKey('one').value?.id).toBe(1)
        expect(request).toHaveBeenCalledTimes(1)
    })

    it('resumes directory reads, which have no items', async () => {
        const { repository, request } = readyRepository([{ name: 'no key' } as Row])
        const useStore = defineStoreRepository(repository, 'users')
        const store = useStore(resumePinia((await renderPage(useStore, { directory: true })).pinia))
        const users = readInScope(store, { directory: true })
        expect(users.isSuccess.value).toBe(true)
        expect(users.data.value).toEqual([{ name: 'no key' }])
        expect(store.items.size).toBe(0)
        expect(request).toHaveBeenCalledTimes(1)
    })

    it('resumes every page of a group', async () => {
        const { repository, respond } = manualRepository<Row>()
        const useStore = defineStoreRepository(repository, 'users')
        const readPages = async (store: ReturnType<UseStore>) => {
            const users = readInScope(store, { group: true, immediate: false })
            const pages = [users.execute({ page: 1 }), users.execute({ page: 2 })]
            respond.forEach((send, i) => send({ ok: true, data: [rows[i]] }))
            await Promise.all(pages)
            return users.data.value
        }
        const server = createPinia()
        expect(await readPages(useStore(server))).toEqual(rows)
        expect(await readPages(useStore(resumePinia(server)))).toEqual(rows)
        expect(respond).toHaveLength(2)
    })

    it('leaves out failed and pending reads, which the browser sends again', async () => {
        const { repository, respond, fail } = manualRepository<Row>()
        const useStore = defineStoreRepository(repository, 'users')
        const server = createPinia()
        const store = useStore(server)
        const done = readInScope(store, {}, { a: 1 })
        const failed = readInScope(store, {}, { a: 2 })
        readInScope(store, {}, { a: 3 })
        respond[0]({ ok: true, data: rows })
        fail[1](new Error('down'))
        await vi.waitFor(() => expect([done.isSuccess.value, failed.isError.value]).toEqual([true, true]))

        const browser = useStore(resumePinia(server))
        expect(browser.hashes.size).toBe(1)
        expect(readInScope(browser, {}, { a: 1 }).status.value).toBe('success')
        const again = readInScope(browser, {}, { a: 2 })
        expect(again.status.value).toBe('loading')
        expect(readInScope(browser, {}, { a: 3 }).status.value).toBe('loading')
        expect(respond).toHaveLength(5)
        respond[3]({ ok: true, data: [{ id: 3, name: 'three' }] })
        await vi.waitFor(() => expect(again.item.value?.name).toBe('three'))
    })

    it('writes plain JSON: no queries, mutations or unused items', async () => {
        const { repository } = readyRepository([rows[0]])
        const useStore = defineStoreRepository(repository, 'users')
        const { pinia } = await renderPage(useStore)
        const store = useStore(pinia)
        await store.submit({ id: 1, name: 'saved' }, { from: 'submit' })
        await store.remove({ id: 9 })
        store.items.set(5, { id: 5, name: 'unused' })
        const state = dehydrateState(pinia.state.value)
        expect(JSON.parse(JSON.stringify(state))).toEqual({
            users: {
                items: [[1, rows[0]]],
                hashes: [[expect.stringMatching(/^read-/), { keys: [1], params: { a: 1 }, directory: false }]],
            },
        })
    })

    it('resumes in the Pinia it receives, inside an app that uses another one', async () => {
        const { repository, request } = readyRepository(rows)
        const useStore = defineStoreRepository(repository, 'users')
        const browser = resumePinia((await renderPage(useStore)).pinia)
        const app = createSSRApp({}).use(createPinia())
        const store = app.runWithContext(() => useStore(browser))
        expect(readInScope(store).data.value).toEqual(rows)
        expect(request).toHaveBeenCalledTimes(1)
        // the definition is still the one Pinia made
        expect(useStore.$id).toBe('users')
        expect(app.runWithContext(() => useStore())).not.toBe(store)
        expect(useStore(browser)).toBe(store)
    })

    it('leaves other stores alone, and a state it did not write', async () => {
        const useCounter = defineStore('counter', () => ({ count: ref(3), none: ref(null) }))
        const pinia = createPinia()
        useCounter(pinia)
        expect(dehydrateState(pinia.state.value)).toEqual({ counter: { count: 3, none: null } })

        // the names of the maps do not make a store of this library
        const useOther = defineStore('other', () => ({
            queries: ref(new Map()),
            items: ref(new Map([[1, 'one']])),
            hashes: ref(new Map()),
        }))
        useOther(pinia)
        expect(dehydrateState(pinia.state.value).other).toBe(pinia.state.value.other)

        // e.g. from a serializer that keeps maps
        const { repository, request } = readyRepository(rows)
        const useStore = defineStoreRepository(repository, 'users')
        const { queries, items, hashes } = useStore((await renderPage(useStore)).pinia)
        const browser = createPinia()
        browser.state.value.users = { queries: new Map(queries), items: new Map(items), hashes: new Map(hashes) }
        expect(readInScope(useStore(browser)).data.value).toEqual(rows)
        expect(request).toHaveBeenCalledTimes(1)
    })

    it('finds the stores of another copy of the library', async () => {
        // a server can bundle the app and import dehydrateState() from node_modules
        const { repository } = readyRepository(rows)
        const { pinia } = await renderPage(defineStoreRepository(repository, 'users'))
        vi.resetModules()
        const copy = await import('../src/index')
        expect(copy.dehydrateState).not.toBe(dehydrateState)
        expect(copy.dehydrateState(pinia.state.value)).toEqual(dehydrateState(pinia.state.value))
        expect(copy.dehydrateState(pinia.state.value).users.hashes).toHaveLength(1)
    })

    it('keeps the state a Pinia plugin adds to the store', async () => {
        const { repository } = readyRepository(rows)
        const useStore = defineStoreRepository(repository, 'users')
        const theme = (initial: string) => ({ store }: { store: { $state: Record<string, unknown> } }) => {
            store.$state.theme ??= ref(initial)
        }
        const server = createPinia()
        server.use(theme('dark'))
        const { pinia } = await renderPage(useStore, undefined, server)
        const browser = resumePinia(pinia)
        browser.use(theme('light'))
        createSSRApp({}).use(browser)
        const store = useStore(browser)
        expect(store.$state).toMatchObject({ theme: 'dark' })
        expect(readInScope(store).data.value).toEqual(rows)
    })

    it.each([Symbol('key'), Number.NaN, Number.POSITIVE_INFINITY])('leaves out a read with a key JSON cannot keep: %s', async (key) => {
        const { repository } = readyRepository(rows)
        const useStore = defineStoreRepository(repository, 'users', { keyProperty: row => row.id === 1 ? key : row.id })
        const { html, pinia } = await renderPage(useStore)
        expect(html).toBe('<p>one,two</p>')
        expect(dehydrateState(pinia.state.value)).toEqual({ users: { items: [], hashes: [] } })
    })

    it('converts the other values as JSON.stringify does', async () => {
        const date = new Date(0)
        const { repository } = readyRepository<Row>([{ id: 1, name: 'one', date, tags: new Map([[1, 2]]) } as Row])
        const useStore = defineStoreRepository(repository, 'users')
        const store = useStore(resumePinia((await renderPage(useStore)).pinia))
        expect(readInScope(store).item.value).toEqual({ id: 1, name: 'one', date: date.toISOString(), tags: {} })
    })
})

describe('restored reads', () => {
    beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    async function restoredStore(options?: Parameters<typeof defineStoreRepository<Row>>[2]) {
        const manual = manualRepository<Row>()
        const useStore = defineStoreRepository(manual.repository, 'users', options)
        const server = createPinia()
        const read = useStore(server).read({ a: 1 }, { keepAlive: true })
        manual.respond[0]({ ok: true, data: rows })
        await read
        return { ...manual, store: useStore(resumePinia(server)), useStore, server }
    }

    it('counts the persistence from the browser clock', async () => {
        vi.useFakeTimers()
        const { useStore, server, respond } = await restoredStore()
        vi.setSystemTime(Date.now() + 5 * HOUR)
        const store = useStore(resumePinia(server))
        expect(readInScope(store).status.value).toBe('success')
        await vi.advanceTimersByTimeAsync(HOUR / 2)
        expect(readInScope(store).status.value).toBe('success')
        expect(respond).toHaveLength(1)
        await vi.advanceTimersByTimeAsync(HOUR)
        expect(readInScope(store).status.value).toBe('loading')
        expect(respond).toHaveLength(2)
    })

    it('shows a read with no persistence to the whole hydration pass, then asks again', async () => {
        const { store, respond } = await restoredStore()
        const first = readInScope(store, { persistence: 0 })
        // an async setup continues in a microtask of the same pass
        await first.execute()
        const second = readInScope(store, { persistence: 0 })
        expect([first.status.value, second.status.value]).toEqual(['success', 'success'])
        expect(respond).toHaveLength(1)
        await new Promise(resolve => setTimeout(resolve))
        expect(readInScope(store, { persistence: 0 }).status.value).toBe('loading')
        expect(respond).toHaveLength(2)
    })

    it('sends the request of a forced execution or of a reset', async () => {
        const { store, respond } = await restoredStore()
        const users = readInScope(store)
        void users.execute(true)
        expect(respond).toHaveLength(2)
        respond[1]({ ok: true, data: [{ id: 1, name: 'fresh' }] })
        await vi.waitFor(() => expect(users.item.value?.name).toBe('fresh'))

        const other = await restoredStore()
        const page = readInScope(other.store)
        page.reset()
        expect(page.data.value).toEqual([])
        expect(other.store.items.size).toBe(0)
        void page.execute({ a: 1 })
        expect(page.status.value).toBe('loading')
        expect(other.respond).toHaveLength(2)
    })

    it('has no owner: cleanUp() removes what no query uses', async () => {
        const { store } = await restoredStore()
        expect([store.queries.size, store.hashes.size, store.items.size]).toEqual([0, 1, 2])
        const users = readInScope(store)
        store.cleanUp()
        expect([store.queries.size, store.hashes.size, store.items.size]).toEqual([1, 1, 2])
        users.unmount()
        store.cleanUp()
        expect([store.queries.size, store.hashes.size, store.items.size]).toEqual([0, 0, 0])

        const { store: unread } = await restoredStore()
        unread.cleanUp()
        expect([unread.hashes.size, unread.items.size]).toEqual([0, 0])
    })

    it('takes a later submit and remove like a store filled in the browser', async () => {
        const run = async ({ store, respond }: Pick<Awaited<ReturnType<typeof restoredStore>>, 'store' | 'respond'>) => {
            const users = readInScope(store)
            const sent = respond.length
            const refresh = users.execute(true)
            const save = store.submit({ id: 1, name: 'saved' })
            respond[sent + 1]({ ok: true, data: [{ id: 1, name: 'saved' }] })
            await save
            // an older response arrives last and must not undo the save
            respond[sent]({ ok: true, data: rows })
            await refresh
            const names = () => users.data.value.map(row => row.name)
            const afterSave = names()
            const remove = store.remove({ id: 'two' })
            respond[sent + 2]({ ok: true })
            await remove
            return [afterSave, names()]
        }
        const filled = manualRepository<Row>()
        const store = defineStoreRepository(filled.repository, 'users')(createPinia())
        const read = store.read({ a: 1 }, { keepAlive: true })
        filled.respond[0]({ ok: true, data: rows })
        await read
        const expected = [['saved', 'two'], ['saved']]
        expect(await run({ store, respond: filled.respond })).toEqual(expected)
        expect(await run(await restoredStore())).toEqual(expected)
    })
})

describe('server requests', () => {
    beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => {
        vi.restoreAllMocks()
    })

    /** An API that answers with the user of the request, after both have arrived. */
    function userApi() {
        const fetch = vi.fn(async (request: Request) => {
            await new Promise(resolve => setTimeout(resolve, 5))
            return Response.json([{ id: 1, name: request.headers.get('x-user') }])
        })
        const createRepository = (user?: string) => new RepositoryHttp<Row>(
            new HttpClient({ fetch: fetch as typeof globalThis.fetch, ...(user ? { headers: { 'x-user': user } } : {}) }),
            'https://myapi.com/users/:id?',
        )
        return { fetch, createRepository }
    }
    const as = (user: string) => ({ repositoryOptions: { headers: { 'x-user': user } } })

    it('does not share data between concurrent requests', async () => {
        const { fetch, createRepository } = userApi()
        const repository = createRepository()
        const useStore = defineStoreRepository(repository, 'users')
        const [ada, bob] = await Promise.all([renderPage(useStore, as('ada')), renderPage(useStore, as('bob'))])
        expect([ada.html, bob.html]).toEqual(['<p>ada</p>', '<p>bob</p>'])
        expect(fetch).toHaveBeenCalledTimes(2)
        useStore(ada.pinia).items.get(1)!.name = 'edited'
        expect(useStore(bob.pinia).items.get(1)!.name).toBe('bob')

        // two definitions on one repository, each the first store of its Pinia
        const useOther = defineStoreRepository(repository, 'other')
        const [one, two] = await Promise.all([renderPage(useStore, as('ada')), renderPage(useOther, as('bob'))])
        expect([one.html, two.html]).toEqual(['<p>ada</p>', '<p>bob</p>'])
    })

    it.each(['fixed', 7, true, undefined, ''])('keeps the explicit key %s inside its Pinia', async (key) => {
        const { fetch, createRepository } = userApi()
        const useStore = defineStoreRepository(createRepository(), 'users')
        const options = (user: string) => ({ repositoryOptions: { key, headers: { 'x-user': user } } })
        const [ada, bob] = await Promise.all([renderPage(useStore, options('ada')), renderPage(useStore, options('bob'))])
        expect([ada.html, bob.html]).toEqual(['<p>ada</p>', '<p>bob</p>'])
        expect(fetch).toHaveBeenCalledTimes(2)

        // one Pinia still joins its own requests by that key
        const store = useStore(createPinia())
        await Promise.all([1, 2].map(() => store.read({ id: 1 }, { ...options('eve'), persistence: 0 })))
        expect(fetch).toHaveBeenCalledTimes(3)
    })

    it('keeps the plain key for the first Pinia and one it cannot imitate for the next', async () => {
        vi.resetModules()
        const { defineStoreRepository: defineFresh } = await import('../src/index')
        const { repository, request } = readyRepository(rows)
        const useStore = defineFresh(repository, 'users', { hashFunction: () => 1 })
        const keyWith = async (pinia: Pinia, key?: string | number) => {
            const users = useStore(pinia).read({}, { persistence: 0, ...(key ? { repositoryOptions: { key } } : {}) })
            const sent = (request.mock.lastCall as unknown as [unknown, { key: string }])[1].key
            await users
            return sent
        }
        const [first, second] = [createPinia(), createPinia()]
        expect(await keyWith(first)).toBe('read-1')
        expect(await keyWith(first, 'orders')).toBe('orders')
        const scoped = await keyWith(second, 'orders')
        expect(scoped).toContain('orders')
        // a repository tells a number from a string
        const keys = [7, '7', Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 'Infinity']
        expect(new Set(await Promise.all(keys.map(key => keyWith(second, key)))).size).toBe(keys.length)
        expect(await keyWith(second, 'orders')).toBe(scoped)
        for (const guess of ['1:orders', '1-orders', 'orders-1', '0:orders']) {
            expect(await keyWith(first, guess)).not.toBe(scoped)
        }
    })

    it('still joins equal requests of one Pinia, even with no persistence', async () => {
        const { fetch, createRepository } = userApi()
        const store = defineStoreRepository(createRepository('ada'), 'users')(createPinia())
        await Promise.all([1, 2].map(() => store.read({ id: 1 }, { persistence: 0 })))
        expect(fetch).toHaveBeenCalledTimes(1)
    })

    it('uses the repository of the request when its store is created first', async () => {
        const { createRepository } = userApi()
        const createStore = (user?: string) => defineStoreRepository(createRepository(user), 'users')
        const useStore = createStore()
        const pages = await Promise.all(['ada', 'bob'].map((user) => {
            const pinia = createPinia()
            createStore(user)(pinia)
            return renderPage(useStore, undefined, pinia)
        }))
        expect(pages.map(page => page.html)).toEqual(['<p>ada</p>', '<p>bob</p>'])
    })

    it('renders with onServerPrefetch in a synchronous setup', async () => {
        const { repository } = readyRepository(rows)
        const useStore = defineStoreRepository(repository, 'users')
        const html = await renderToString(createSSRApp({
            setup() {
                const users = useStore().read()
                onServerPrefetch(async () => {
                    await users
                })
                return () => h('p', users.status.value)
            },
        }).use(createPinia()))
        expect(html).toBe('<p>success</p>')
    })

    it.each([
        { options: undefined, html: 'success one,two', calls: 1 },
        { options: { immediate: false }, html: 'idle ', calls: 0 },
    ])('waits for the read of ReadProvider with $options', async ({ options, html, calls }) => {
        const { repository, request } = readyRepository(rows)
        const useStore = defineStoreRepository(repository, 'users')
        const page = await renderToString(createSSRApp({
            setup() {
                const { ReadProvider } = useStore()
                return () => h(ReadProvider, { options }, {
                    default: ({ status, data }: { status: string, data: Row[] }) => `${status} ${data.map(row => row.name).join()}`,
                })
            },
        }).use(createPinia()))
        expect(page).toContain(html)
        expect(request).toHaveBeenCalledTimes(calls)
    })

    it('renders the error of ReadProvider instead of failing the page', async () => {
        const { repository, fail } = manualRepository<Row>()
        const useStore = defineStoreRepository(repository, 'users')
        const page = renderToString(createSSRApp({
            setup() {
                const { ReadProvider } = useStore()
                return () => h(ReadProvider, null, { default: ({ error }: { error?: Error }) => error?.message ?? 'loading' })
            },
        }).use(createPinia()))
        await vi.waitFor(() => expect(fail).toHaveLength(1))
        fail[0](new Error('down'))
        expect(await page).toContain('down')
    })

    it('reads once for the guard and the components of a page, even with no persistence', async () => {
        const { repository, request } = readyRepository(rows)
        const useStore = defineStoreRepository(repository, 'users')
        const read = () => useStore().read({ a: 1 }, { persistence: 0 })
        const First = {
            setup() {
                const users = read()
                onServerPrefetch(async () => {
                    await users
                })
                return () => h('p', users.status.value)
            },
        }
        // its setup runs while the first component is about to render
        const Late = defineAsyncComponent(async () => First)
        const app = createSSRApp({ render: () => [h(First), h(Late), h(First)] })
        const pinia = createPinia()
        app.use(pinia)
        await useStore(pinia).read({ a: 1 }, { persistence: 0 })
        await new Promise(resolve => setTimeout(resolve, 5))
        expect((await renderToString(app)).match(/<p>\w+/g)).toEqual(['<p>success', '<p>success', '<p>success'])
        expect(request).toHaveBeenCalledTimes(1)
    })

    it.each([
        { name: 'the draft', edit: (draft: Row) => { draft.name = 'filled' } },
        { name: 'the params', edit: (_draft: Row, params: { team: string }) => { params.team = 'reds' } },
    ])('does not save by itself when the render changes $name', async ({ edit }) => {
        const { repository, request } = readyRepository(rows)
        const useStore = defineStoreRepository(repository, 'users')
        const timer = vi.spyOn(globalThis, 'setTimeout')
        const page = await renderToString(createSSRApp({
            setup() {
                const draft = ref<Row>({ id: 1, name: '' })
                const params = ref({ team: '' })
                useStore().submit(draft, params, { immediate: false, autoExecute: true, autoExecuteDebounce: 1 })
                edit(draft.value, params.value)
                onServerPrefetch(async () => edit(draft.value, params.value))
                return () => h('p', draft.value.name)
            },
        }).use(createPinia()))
        expect(page).toMatch(/^<p>/)
        expect(timer).not.toHaveBeenCalled()
        expect(request).not.toHaveBeenCalled()
    })

    it('leaves no timer or listener behind', async () => {
        expect(typeof window).toBe('undefined')
        const timers = [vi.spyOn(globalThis, 'setTimeout'), vi.spyOn(globalThis, 'setInterval')]
        const listeners = vi.spyOn(EventTarget.prototype, 'addEventListener')
        const { repository } = readyRepository(rows)
        const useStore = defineStoreRepository(repository, 'users', { cleanUpEvery: 1 })
        const { pinia } = await renderPage(useStore, {
            autoExecute: true,
            autoExecuteDebounce: 5,
            autoExecuteOnWindowFocus: true,
            autoExecuteOnDocumentVisibility: true,
        })
        dehydrateState(pinia.state.value)
        timers.forEach(timer => expect(timer).not.toHaveBeenCalled())
        expect(listeners).not.toHaveBeenCalled()
    })
})
