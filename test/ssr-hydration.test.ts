import type { Pinia } from 'pinia'
import type { Component } from 'vue'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, createSSRApp, defineAsyncComponent, defineComponent, h, nextTick, onMounted, onServerPrefetch, Suspense } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { defineStoreRepository } from '../src/index'
import { readyRepository, resumePinia } from './utils'

const HOUR = 60 * 60 * 1000
const rows = [{ id: 1, name: 'one' }, { id: 2, name: 'two' }]

describe('request keys', () => {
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
})

describe('hydration', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        vi.spyOn(console, 'warn')
        vi.spyOn(console, 'error')
    })
    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
        document.body.innerHTML = ''
    })

    function setup() {
        const { repository, request } = readyRepository(rows)
        const useStore = defineStoreRepository(repository, 'users')
        // one component that awaits the read, one that lets the server wait for it
        const List = (persistence?: number) => defineComponent({
            async setup() {
                const users = useStore().read({ a: 1 }, { persistence })
                await users
                return () => h('ul', users.isLoading.value ? 'loading' : users.data.value.map(row => h('li', row.name)))
            },
        })
        const Count = (persistence?: number) => defineComponent({
            setup() {
                const users = useStore().read({ a: 1 }, { persistence })
                onServerPrefetch(async () => {
                    await users
                })
                return () => h('b', users.isLoading.value ? 'loading' : users.data.value.length)
            },
        })
        return { useStore, request, List, Count }
    }

    /** Renders `Page` and hydrates its HTML. `request` then counts the browser only. */
    async function hydrate(Page: Component, request: ReturnType<typeof setup>['request'], elapsed = 0, beforeMount?: (pinia: Pinia) => Promise<void>) {
        const server = createPinia()
        const html = await renderToString(createSSRApp(Page).use(server))
        expect(request).toHaveBeenCalled()
        request.mockClear()
        const container = document.createElement('div')
        document.body.append(container)
        container.innerHTML = html
        const first = container.querySelector('li, b')
        const pinia = resumePinia(server)
        vi.setSystemTime(Date.now() + elapsed)
        const app = createSSRApp(Page).use(pinia)
        await beforeMount?.(pinia)
        app.mount(container)
        await vi.advanceTimersByTimeAsync(0)
        return { app, html, container, first, pinia }
    }

    function expectClean({ html, container, first }: Awaited<ReturnType<typeof hydrate>>) {
        expect(console.warn).not.toHaveBeenCalled()
        expect(console.error).not.toHaveBeenCalled()
        expect(container.innerHTML).toBe(html)
        // the nodes of the server were adopted, not replaced
        expect(container.querySelector('li, b')).toBe(first)
    }

    it.each([
        { name: 'a fresh page', persistence: undefined, elapsed: 0 },
        { name: 'a page older than the persistence', persistence: undefined, elapsed: 5 * HOUR },
        { name: 'reads with no persistence', persistence: 0, elapsed: 5 * HOUR },
    ])('adopts the server HTML of $name', async ({ persistence, elapsed }) => {
        const { request, List, Count } = setup()
        const readers = [List(persistence), Count(persistence), Count(persistence)]
        const page = await hydrate({
            render: () => h(Suspense, null, { default: () => h('main', readers.map(reader => h(reader))) }),
        }, request, elapsed)
        expect(page.html).toContain('<li>one</li><li>two</li>')
        expect(page.html).toContain('<b>2</b>')
        expectClean(page)
        expect(request).not.toHaveBeenCalled()
        page.app.unmount()
    })

    it('adopts the server HTML of ReadProvider', async () => {
        const { useStore, request } = setup()
        const page = await hydrate({
            setup() {
                const { ReadProvider } = useStore()
                return () => h('main', [h(ReadProvider, { params: { a: 1 } }, {
                    default: ({ isLoading, data }: { isLoading: boolean, data: typeof rows }) => h('b', isLoading ? 'loading' : data.length),
                })])
            },
        }, request, 5 * HOUR)
        expect(page.html).toContain('<b>2</b>')
        expectClean(page)
        expect(request).not.toHaveBeenCalled()
        page.app.unmount()
    })

    it('recovers from a read that failed on the server', async () => {
        const { useStore, request } = setup()
        request.mockImplementationOnce(() => ({ responsePromise: Promise.reject(new Error('down')) }))
        vi.mocked(console.warn).mockImplementation(() => {})
        vi.mocked(console.error).mockImplementation(() => {})
        const page = await hydrate({
            setup() {
                const { ReadProvider } = useStore()
                return () => h('main', [h(ReadProvider, null, { default: ({ status }: { status: string }) => h('b', status) })])
            },
        }, request)
        expect(page.html).toContain('<b>error</b>')
        expect(request).toHaveBeenCalledTimes(1)
        expect(page.container.querySelector('b')?.textContent).toBe('success')
        page.app.unmount()
    })

    it('stays reactive after hydration', async () => {
        const { useStore, request, Count } = setup()
        const page = await hydrate(Count(), request)
        expectClean(page)
        const store = useStore(page.pinia)
        await store.remove({ id: 2 })
        await nextTick()
        expect(page.container.innerHTML).toBe('<b>1</b>')
        page.app.unmount()
    })

    function lazyPage(persistence?: number, sibling = false) {
        const context = setup()
        let hydrateLater!: () => void
        const component = context.List(persistence)
        const Sibling = context.Count(persistence)
        const Lazy = defineAsyncComponent({
            loader: async () => component,
            hydrate: (run) => {
                hydrateLater = run
            },
        })
        const Page = {
            setup() {
                context.useStore()
                return () => h(Suspense, null, { default: () => h('main', sibling ? [h(Sibling), h(Lazy)] : [h(Lazy)]) })
            },
        }
        return { ...context, Page, hydrateLater: () => hydrateLater() }
    }

    async function hydrateLazy(persistence?: number, sibling = false) {
        const lazy = lazyPage(persistence, sibling)
        return { ...lazy, page: await hydrate(lazy.Page, lazy.request) }
    }

    it('keeps the data of a component that hydrates after the idle clean up', async () => {
        const { Page, request, useStore, hydrateLater } = lazyPage()
        const page = await hydrate(Page, request)
        const store = useStore(page.pinia)
        await vi.advanceTimersByTimeAsync(HOUR / 2)
        // resetting another query is not a reason to drop it either
        await store.read({ a: 2 }, { name: 'other', keepAlive: true })
        store.resetQuery('other')
        expect(request).toHaveBeenCalledTimes(1)
        hydrateLater()
        await vi.advanceTimersByTimeAsync(0)
        expectClean(page)
        expect(request).toHaveBeenCalledTimes(1)
        expect([...store.queries.values()].some(query => query.enabled)).toBe(true)
        page.app.unmount()
    })

    describe('after a router guard', () => {
        /** A guard reads, the chunk of the page arrives `delay` ms later, then the page hydrates. */
        async function navigate(delay: number, persistence?: number) {
            const context = setup()
            const { useStore, request, List, Count } = context
            const readers = [List(persistence), Count(persistence)]
            const Page = { render: () => h(Suspense, null, { default: () => h('main', readers.map(reader => h(reader))) }) }
            const guard = (pinia: Pinia) => useStore(pinia).read({ a: 1 }, { persistence })
            const page = await hydrate(Page, request, 0, async (pinia) => {
                await guard(pinia)
                await vi.advanceTimersByTimeAsync(delay)
            })
            return { ...context, page, guard }
        }

        it.each([
            { name: 'at once', delay: 0, persistence: undefined },
            { name: 'after the idle clean up', delay: 10_000, persistence: undefined },
            { name: 'at once, with no persistence', delay: 0, persistence: 0 },
            { name: 'after a chunk, with no persistence', delay: 50, persistence: 0 },
            { name: 'after the idle clean up, with no persistence', delay: 10_000, persistence: 0 },
        ])('hydrates $name', async ({ delay, persistence }) => {
            const { page, request } = await navigate(delay, persistence)
            expectClean(page)
            expect(request).not.toHaveBeenCalled()
            page.app.unmount()
        })

        it.each(['guard', 'component', 'mounted hook'])('asks again on the next navigation with no persistence: %s', async (reader) => {
            const { page, request, guard, useStore, Count } = await navigate(50, 0)
            page.app.unmount()
            const Manual = defineComponent({
                setup() {
                    const { execute } = useStore().read({ a: 1 }, { persistence: 0, immediate: false })
                    onMounted(() => execute())
                    return () => h('i')
                },
            })
            if (reader === 'guard') {
                await guard(page.pinia)
            }
            else {
                // mounted by the browser, so there is no HTML to match
                createApp(reader === 'component' ? Count(0) : Manual).use(page.pinia).mount(document.createElement('div'))
                await vi.advanceTimersByTimeAsync(0)
            }
            expect(request).toHaveBeenCalledTimes(1)
        })
    })

    it('shows the server data to a late component that shares a read with no persistence', async () => {
        const { page, request, hydrateLater } = await hydrateLazy(0, true)
        await vi.advanceTimersByTimeAsync(HOUR / 2)
        hydrateLater()
        await vi.advanceTimersByTimeAsync(0)
        expectClean(page)
        expect(request).not.toHaveBeenCalled()
        page.app.unmount()
    })

    it('drops data nobody asked for once its persistence is over', async () => {
        const { Page, request, useStore } = lazyPage()
        const page = await hydrate(Page, request)
        const store = useStore(page.pinia)
        const nextIdle = async () => {
            window.dispatchEvent(new Event('mousedown'))
            await vi.advanceTimersByTimeAsync(5000)
        }
        await nextIdle()
        expect([store.hashes.size, store.items.size]).toEqual([1, 2])
        await vi.advanceTimersByTimeAsync(HOUR)
        await nextIdle()
        expect([store.hashes.size, store.items.size]).toEqual([0, 0])
        page.app.unmount()
    })

    it('frees everything on the idle after the unmount', async () => {
        const { useStore, request, Count } = setup()
        const page = await hydrate(Count(), request)
        const store = useStore(page.pinia)
        await vi.advanceTimersByTimeAsync(5000)
        expect([store.queries.size, store.hashes.size, store.items.size]).toEqual([1, 1, 2])
        page.app.unmount()
        window.dispatchEvent(new Event('mousedown'))
        await vi.advanceTimersByTimeAsync(5000)
        expect([store.queries.size, store.hashes.size, store.items.size]).toEqual([0, 0, 0])
    })
})
