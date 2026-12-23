import type { Repository } from '@volverjs/data'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref, watch } from 'vue'
import { defineStoreRepository } from '../src/index'
import ReadProvider from './components/ReadProvider.vue'
import { createTestRepository } from './repository'
import {
    fetchMock,
    foreignThenables,
    manualRepository,
    mountWithPinia,
    requestedId,
    sentRequests,
    setupStoreTest,
} from './utils'

type Entity = { id: string }
const repositoryHttp = createTestRepository<Entity>()

describe('read advanced', () => {
    setupStoreTest()

    it('disables the query on cleanup by default', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-cleanup-default',
        )
        const { read, getQueryByName } = useStore()
        const { cleanup } = read({ id: '1' }, { name: 'q' })
        await flushPromises()
        expect(getQueryByName('q').value?.enabled).toBe(true)
        cleanup()
        expect(getQueryByName('q').value?.enabled).toBe(false)
    })

    it('keeps the query alive on cleanup when keepAlive is true', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-keepalive',
        )
        const { read, getQueryByName } = useStore()
        const { cleanup } = read({ id: '1' }, { name: 'q', keepAlive: true })
        await flushPromises()
        expect(getQueryByName('q').value?.enabled).toBe(true)
        cleanup()
        expect(getQueryByName('q').value?.enabled).toBe(true)
    })

    it('getItemByKey reacts to a ref key', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }, { id: '2' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-reactive-key',
        )
        const { read, getItemByKey } = useStore()
        read({})
        await flushPromises()
        const key = ref('1')
        const item = getItemByKey(key)
        expect(item.value?.id).toBe('1')
        key.value = '2'
        expect(item.value?.id).toBe('2')
    })

    it('keeps the later cache renewal made by a synchronous subscriber watcher', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, hashes } = defineStoreRepository<Entity>(repository, 'nested-renewal')()
        const clock = vi.spyOn(Date, 'now').mockReturnValue(95)
        try {
            const first = read({}, { keepAlive: true })
            respond[0]({ ok: true, data: [{ id: 'cached' }] })
            await first
            const [entry] = hashes.values()
            const stop = watch(() => entry.storeQueries.size, () => {
                stop()
                clock.mockReturnValue(105)
                read({}, { name: 'nested', keepAlive: true })
            }, { flush: 'sync' })
            clock.mockReturnValue(100)
            await read({}, { name: 'outer', keepAlive: true })
            clock.mockReturnValue(112)
            const hit = read({}, { persistence: 10 })
            expect(respond).toHaveLength(1)
            expect((await hit).item?.id).toBe('cached')
            expect(entry.timestamp).toBe(112)
        }
        finally {
            clock.mockRestore()
        }
    })

    it('does not refetch a cached query within the persistence window', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-persistence-cache',
        )
        const { read } = useStore()
        const first = read({ id: '1' })
        await flushPromises()
        expect(first.isSuccess.value).toBe(true)
        // a second read with the same params hits the cache, no extra request
        const second = read({ id: '1' })
        await flushPromises()
        expect(second.isSuccess.value).toBe(true)
        expect(fetchMock.mock.calls.length).toBe(1)
    })

    it('awaiting with immediate false resolves at once to the current snapshot', async () => {
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-await-not-immediate',
        )
        const { read } = useStore()
        const result = read({ id: '1' }, { immediate: false })
        const before = await result
        expect(before.isSuccess).toBe(false)
        expect(before.isError).toBe(false)
        expect(before.aborted).toBe(false)
        expect(before.data).toEqual([])
        expect(fetchMock.mock.calls).toHaveLength(0)
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }]))
        await result.execute()
        const after = await result
        expect(after.item?.id).toBe('1')
        expect(fetchMock.mock.calls).toHaveLength(1)
    })

    it('awaiting while executeWhen is false resolves at once without a request', async () => {
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-await-execute-when',
        )
        const { read } = useStore()
        const executeWhen = ref(false)
        const { isSuccess, aborted } = await read({ id: '1' }, { executeWhen })
        expect(isSuccess).toBe(false)
        expect(aborted).toBe(false)
        expect(fetchMock.mock.calls).toHaveLength(0)
    })

    it('awaiting with autoExecute settles on the first execution only', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-await-auto-execute',
        )
        const { read } = useStore()
        const params = ref({ id: '1' })
        // owned by a scope, as in a component: awaiting does not release it
        const scope = effectScope()
        const result = scope.run(() => read(params, { autoExecute: true }))!
        const first = await result
        expect(first.item?.id).toBe('1')
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '2' }]))
        params.value.id = '2'
        await nextTick()
        await flushPromises()
        expect(result.item.value?.id).toBe('2')
        // the awaitable is the first execution: it does not follow the watcher
        expect(await result).toBe(first)
        expect(fetchMock.mock.calls).toHaveLength(2)
        scope.stop()
    })

    it('awaiting an aborted read resolves with aborted true', async () => {
        fetchMock.mockResponse(JSON.stringify([{ id: '2' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-await-aborted',
        )
        const { read } = useStore()
        const result = read({ id: '1' })
        // a new execution with other params aborts the immediate one: the abort
        // is synchronous, before the first fetch is sent, so the order is fixed
        result.execute({ id: '2' })
        const { aborted, isError } = await result
        expect(aborted).toBe(true)
        expect(isError).toBe(false)
        await flushPromises()
        expect(result.item.value?.id).toBe('2')
    })

    it.each([false, true])('does not expose a cached successor in an aborted snapshot (shared: %s)', async (shared) => {
        const { repository, respond } = manualRepository<Entity>()
        const { read } = defineStoreRepository<Entity>(repository, `aborted-snapshot-${shared}`)()
        const cached = read({ page: 2 }, { keepAlive: true })
        respond[0]({ ok: true, data: [{ id: 'other' }], metadata: { page: 2 } })
        await cached
        const first = read({ page: 1 }, { keepAlive: true })
        const joined = shared ? read({ page: 1 }) : undefined
        await first.execute({ page: 2 })
        if (joined) {
            respond[1]({ ok: true, data: [{ id: 'shared' }] })
            expect((await joined).item?.id).toBe('shared')
        }
        const result = await first
        expect(result.aborted).toBe(true)
        expect(result.isSuccess).toBe(false)
        expect(result.isError).toBe(false)
        expect(result.query?.params).toEqual({ page: 1 })
        expect(result.data).toEqual([])
        expect(result.metadata?.page).toBeUndefined()
        expect(first.item.value?.id).toBe('other')
    })

    it('awaiting a read that joins a failing request resolves with the error', async () => {
        fetchMock.mockResponseOnce('Bad Request', { status: 400 })
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-await-join-error',
        )
        const { read } = useStore()
        const first = read({ id: '1' })
        // same params while the first request is in flight: it joins it
        const second = read({ id: '1' })
        const [firstSnapshot, secondSnapshot] = await Promise.all([first, second])
        expect(firstSnapshot.isError).toBe(true)
        expect(secondSnapshot.isError).toBe(true)
        expect(secondSnapshot.error).toBeInstanceOf(Error)
        expect(second.error.value).toBe(first.error.value)
        expect(first.error.value).toBeInstanceOf(Error)
        expect(fetchMock.mock.calls).toHaveLength(1)
    })

    it('a read that joins a request keeps it running when the first query moves on', async () => {
        fetchMock.mockResponse((request: Request) => JSON.stringify([{ id: requestedId(request) }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-join-first-moves-on',
        )
        const { read } = useStore()
        const first = read({ id: '1' })
        // same params while the first request is in flight: it joins it
        const second = read({ id: '1' })
        expect(second.isLoading.value).toBe(true)
        // the first query moves on, the second one still waits on the request
        first.execute({ id: '2' })
        expect(second.isLoading.value).toBe(true)
        const [firstSnapshot, secondSnapshot] = await Promise.all([first, second])
        expect(firstSnapshot.aborted).toBe(true)
        expect(secondSnapshot.aborted).toBe(false)
        expect(secondSnapshot.isSuccess).toBe(true)
        expect(secondSnapshot.item?.id).toBe('1')
        await flushPromises()
        expect(second.isSuccess.value).toBe(true)
        expect(second.item.value?.id).toBe('1')
        expect(first.item.value?.id).toBe('2')
        expect(sentRequests()).toEqual([
            { id: '1', aborted: false },
            { id: '2', aborted: false },
        ])
    })

    it('a read that joined a request and moves on neither aborts it nor goes back to it', async () => {
        fetchMock.mockResponse((request: Request) => JSON.stringify([{ id: requestedId(request) }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-join-joiner-moves-on',
        )
        const { read } = useStore()
        const first = read({ id: '1' })
        const second = read({ id: '1' })
        second.execute({ id: '3' })
        const [firstSnapshot, secondSnapshot] = await Promise.all([first, second])
        expect(firstSnapshot.aborted).toBe(false)
        expect(firstSnapshot.item?.id).toBe('1')
        // the join was replaced: it neither waits for nor shows the first hash
        expect(secondSnapshot.aborted).toBe(true)
        await flushPromises()
        expect(first.item.value?.id).toBe('1')
        expect(second.item.value?.id).toBe('3')
        expect(sentRequests()).toEqual([
            { id: '1', aborted: false },
            { id: '3', aborted: false },
        ])
    })

    it('a shared request is aborted once every query waiting on it moves on', async () => {
        fetchMock.mockResponse((request: Request) => JSON.stringify([{ id: requestedId(request) }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-join-all-move-on',
        )
        const store = useStore()
        const first = store.read({ id: '1' })
        const second = store.read({ id: '1' })
        first.execute({ id: '2' })
        second.execute({ id: '3' })
        const [firstSnapshot, secondSnapshot] = await Promise.all([first, second])
        expect(firstSnapshot.aborted).toBe(true)
        expect(secondSnapshot.aborted).toBe(true)
        await flushPromises()
        expect(first.item.value?.id).toBe('2')
        expect(second.item.value?.id).toBe('3')
        expect(sentRequests()).toEqual([
            { id: '1', aborted: true },
            { id: '2', aborted: false },
            { id: '3', aborted: false },
        ])
    })

    it('a repository that hands back the request in flight keeps it for the query asking again', async () => {
        const { repository, respond } = manualRepository<Entity>()
        // like a cache, the repository returns the same request for the same key
        const send = repository.read
        const inFlight = new Map<unknown, ReturnType<typeof send>>()
        repository.read = (params, options) => {
            if (!inFlight.has(options?.key)) {
                inFlight.set(options?.key, send(params, options))
            }
            return inFlight.get(options?.key)!
        }
        const useStore = defineStoreRepository<Entity>(
            repository,
            'read-same-request-handed-back',
        )
        const { read } = useStore()
        // persistence 0: every execution asks the repository again
        const result = read({ id: '1' }, { persistence: 0 })
        const again = result.execute({ id: '1' })
        respond[0]({ ok: true, data: [{ id: '1' }] })
        const { aborted, isSuccess } = await again
        expect(aborted).toBe(false)
        expect(isSuccess).toBe(true)
    })

    it('a read does not join a request aborted but not settled yet', async () => {
        fetchMock.mockResponse((request: Request) => JSON.stringify([{ id: requestedId(request) }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-join-aborted-not-settled',
        )
        const { read } = useStore()
        const first = read({ id: '1' })
        // nobody else waits: moving on aborts the request at once
        first.execute({ id: '2' })
        // the same params before the aborted request settles
        const second = read({ id: '1' })
        const { aborted, isSuccess, item } = await second
        expect(aborted).toBe(false)
        expect(isSuccess).toBe(true)
        expect(item?.id).toBe('1')
        await flushPromises()
        expect(first.item.value?.id).toBe('2')
    })

    it('a query that sends a new request on its hash releases the older one', async () => {
        fetchMock.mockResponse((request: Request) => JSON.stringify([{ id: requestedId(request) }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-same-hash-new-request',
        )
        const { read } = useStore()
        // with persistence 0 every execution sends a request: the repository
        // shares the one in flight for the same params
        const result = read({ id: '1' }, { persistence: 0 })
        result.execute({ id: '1' })
        result.execute({ id: '2' })
        await flushPromises()
        expect(result.item.value?.id).toBe('2')
        expect(sentRequests()).toEqual([
            { id: '1', aborted: true },
            { id: '2', aborted: false },
        ])
    })

    it('a query that joins a newer request on its hash keeps it when the sender moves on', async () => {
        fetchMock.mockResponse((request: Request) => JSON.stringify([{ id: requestedId(request) }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-join-newer-request',
        )
        const { read } = useStore()
        const first = read({ id: '1' })
        // persistence 0: the second query sends its own request on the same hash
        const second = read({ id: '1' }, { persistence: 0 })
        // the first query executes again and joins the newer request
        const again = first.execute({ id: '1' })
        second.execute({ id: '3' })
        const { aborted, isSuccess, item } = await again
        expect(aborted).toBe(false)
        expect(isSuccess).toBe(true)
        expect(item?.id).toBe('1')
    })

    it('two reads sharing a name follow the last params', async () => {
        fetchMock.mockResponse((request: Request) => JSON.stringify([{ id: requestedId(request) }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-shared-name',
        )
        const { read, getQueryByName } = useStore()
        const first = read({ id: '1' }, { name: 'q' })
        read({ id: '1' }, { name: 'q' })
        first.execute({ id: '2' })
        await flushPromises()
        expect(getQueryByName('q').value?.data.map(item => item.id)).toEqual(['2'])
    })

    it('keeps the newest named read started synchronously while a hash is being linked', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, hashes, cleanUp } = defineStoreRepository<Entity>(repository, 'sync-hash-link')()
        const initial = read({ id: '1' }, { name: 'q', keepAlive: true })
        respond[0]({ ok: true, data: [{ id: '1' }] })
        await initial
        const [key] = hashes.keys()
        let next: typeof initial | undefined
        const stop = watch(() => hashes.get(key), () => {
            next = read({ id: '2' }, { name: 'q', keepAlive: true })
        }, { flush: 'sync' })
        const previous = read({ id: '1' }, { name: 'q', persistence: 0, keepAlive: true })
        stop()
        expect(respond).toHaveLength(3)
        respond[2]({ ok: true, data: [{ id: '2' }] })
        expect((await next)?.item?.id).toBe('2')
        respond[1]({ ok: true, data: [{ id: '1' }] })
        await previous
        cleanUp()
        expect(initial.item.value?.id).toBe('2')
        expect(hashes.has(key)).toBe(false)
    })

    it('keeps the cached group snapshot if a query watcher resets the new link', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, queries } = defineStoreRepository<Entity>(repository, 'reset-cache-hit')()
        const options = { name: 'pages', group: true, keepAlive: true }
        const first = read({ page: 1 }, options)
        const cached = read({ page: 2 }, { keepAlive: true })
        respond[0]({ ok: true, data: [{ id: 'first' }] })
        respond[1]({ ok: true, data: [{ id: 'second' }] })
        await Promise.all([first, cached])
        const stop = watch(() => queries.get('pages'), () => first.reset(), { flush: 'sync' })
        const joined = read({ page: 2 }, options)
        stop()
        expect(respond).toHaveLength(2)
        expect((await joined).data.map(row => row.id)).toEqual(['first', 'second'])
        expect(first.data.value).toEqual([])
        expect(cached.item.value?.id).toBe('second')
    })

    it('keeps a deferred read disabled if a loading watcher calls cleanup', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, queries, hashes, cleanUp } = defineStoreRepository<Entity>(repository, 'cleanup-pending')()
        const action = read({}, { name: 'q', immediate: false })
        const stop = watch(() => hashes.size, () => action.cleanup(), { flush: 'sync' })
        const execution = action.execute()
        stop()
        expect(queries.get('q')?.enabled).toBe(false)
        cleanUp()
        respond[0]({ ok: true, data: [{ id: 'late' }] })
        expect((await execution).item?.id).toBe('late')
        expect(queries.has('q')).toBe(false)
        expect(hashes.size).toBe(0)
    })

    it.each([false, true])('honors scope disposal during a refresh (keepAlive: %s)', async (keepAlive) => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `dispose-refresh-${keepAlive}`)()
        const scope = effectScope()
        const action = scope.run(() => store.read({}, { name: 'q', keepAlive }))!
        respond[0]({ ok: true, data: [{ id: 'initial' }] })
        await action
        const [key] = store.hashes.keys()
        const stop = watch(() => store.hashes.get(key), () => scope.stop(), { flush: 'sync' })
        const refresh = action.execute(true)
        stop()
        expect(store.queries.get('q')?.enabled).toBe(keepAlive)
        store.cleanUp()
        respond[1]({ ok: true, data: [{ id: 'fresh' }] })
        expect((await refresh).item?.id).toBe('fresh')
        expect(store.queries.has('q')).toBe(keepAlive)
        expect(store.hashes.has(key)).toBe(keepAlive)
        expect(store.items.has('fresh')).toBe(keepAlive)
    })

    it('honors scope disposal and an immediate sweep during initial publication', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'dispose-initial')()
        const scope = effectScope()
        const stop = watch(() => store.hashes.size, () => {
            stop()
            scope.stop()
            store.cleanUp()
        }, { flush: 'sync' })
        const first = scope.run(() => store.read({}, { name: 'q' }))!
        respond[0]({ ok: true, data: [{ id: 'late' }] })
        expect((await first).item?.id).toBe('late')
        expect(store.queries.has('q')).toBe(false)
        expect(store.hashes.size).toBe(0)
        expect(store.items.size).toBe(0)
    })

    it.each([1, 2])('keeps the active query when the replacement for page %i is disposed during publication', async (page) => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `dispose-incoming-${page}`)()
        const active = effectScope()
        const incoming = effectScope()
        const first = active.run(() => store.read({ page: 1 }, { name: 'q' }))!
        respond[0]({ ok: true, data: [{ id: 'initial' }] })
        await first
        const committed = store.queries.get('q')
        const stop = watch(() => [...store.hashes.values()].find(entry => entry.promise), () => {
            stop()
            incoming.stop()
            store.cleanUp()
        }, { flush: 'sync' })
        const replacement = incoming.run(() => store.read({ page }, { name: 'q', persistence: 0 }))!
        respond[1]({ ok: true, data: [{ id: 'fresh' }] })
        expect((await replacement).item?.id).toBe('fresh')
        expect(store.queries.get('q')).toBe(committed)
        expect(first.item.value?.id).toBe(page === 1 ? 'fresh' : 'initial')
        expect(store.hashes.size).toBe(1)
        active.stop()
        store.cleanUp()
        expect(store.hashes.size).toBe(0)
    })

    it.each([false, true])('keeps the active subscription while detaching the old page (sweep first: %s)', async (sweepFirst) => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `dispose-during-detach-${sweepFirst}`)()
        const first = store.read({ page: 1 }, { name: 'q', keepAlive: true })
        respond[0]({ ok: true, data: [{ id: 'initial' }] })
        await first
        const [entry] = store.hashes.values()
        const incoming = effectScope()
        const stop = watch(() => entry.storeQueries.has('q'), () => {
            stop()
            if (sweepFirst) {
                store.cleanUp()
            }
            incoming.stop()
            store.cleanUp()
        }, { flush: 'sync' })
        const replacement = incoming.run(() => store.read({ page: 2 }, { name: 'q' }))!
        respond[1]({ ok: true, data: [{ id: 'second' }] })
        expect((await replacement).item?.id).toBe('second')
        expect(first.item.value?.id).toBe('initial')
        expect(entry.storeQueries.has('q')).toBe(true)
        expect(store.hashes.size).toBe(1)
    })

    it('protects every committed page when cleanup runs halfway through restoring a group', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'sweep-restoring-group')()
        const options = { name: 'q', group: true, keepAlive: true }
        const first = store.read({ page: 1 }, options)
        const second = store.read({ page: 2 }, options)
        respond[0]({ ok: true, data: [{ id: '1' }] })
        respond[1]({ ok: true, data: [{ id: '2' }] })
        await Promise.all([first, second])
        const [a, b] = store.hashes.values()
        const incoming = effectScope()
        const stopA = watch(() => a.storeQueries.has('q'), (restored) => {
            if (restored) {
                store.cleanUp()
            }
        }, { flush: 'sync' })
        const stopB = watch(() => b.storeQueries.has('q'), (linked) => {
            if (!linked) {
                incoming.stop()
            }
        }, { flush: 'sync' })
        const third = incoming.run(() => store.read({ page: 3 }, { name: 'q' }))!
        stopA()
        stopB()
        respond[2]({ ok: true, data: [{ id: '3' }] })
        await third
        store.cleanUp()
        expect(first.data.value.map(row => row.id)).toEqual(['1', '2'])
        expect(store.hashes.size).toBe(2)
        expect(b.storeQueries.has('q')).toBe(true)
    })

    it('does not release another owner publishing under the same name', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'dispose-during-replacement')()
        const scope = effectScope()
        const first = scope.run(() => store.read({}, { name: 'q' }))!
        respond[0]({ ok: true, data: [{ id: 'initial' }] })
        await first
        const [key] = store.hashes.keys()
        const stop = watch(() => store.hashes.get(key), () => {
            stop()
            scope.stop()
            store.cleanUp()
        }, { flush: 'sync' })
        const next = store.read({}, { name: 'q', persistence: 0, keepAlive: true })
        respond[1]({ ok: true, data: [{ id: 'fresh' }] })
        await next
        expect(next.query.value?.enabled).toBe(true)
        expect(next.item.value?.id).toBe('fresh')
    })

    it('keeps a refresh when a loading watcher cleans up the disabled previous query', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, hashes, queries, cleanUp } = defineStoreRepository<Entity>(repository, 'refresh-disabled')()
        const params = { page: 1 }
        const first = read(params, { name: 'q' })
        respond[0]({ ok: true, data: [{ id: 'initial' }] })
        await first
        expect(queries.get('q')?.enabled).toBe(false)
        const [key] = hashes.keys()
        const stop = watch(() => hashes.get(key), () => cleanUp(), { flush: 'sync' })
        const refresh = read(params, { name: 'q', persistence: 0, keepAlive: true })
        stop()
        respond[1]({ ok: true, data: [{ id: 'fresh' }] })
        expect((await refresh).item?.id).toBe('fresh')
        expect(refresh.item.value?.id).toBe('fresh')
        expect(hashes.get(key)?.storeQueries.has('q')).toBe(true)
        const other = read(params, { name: 'other' })
        expect(respond).toHaveLength(2)
        expect((await other).item?.id).toBe('fresh')
    })

    it.each(['submit', 'remove'])('ignores cleanup of a previous %s after a read reuses the name', async (action) => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `release-${action}`)()
        const options = { name: 'q' }
        const previous = action === 'submit'
            ? store.submit({ id: 'old' }, {}, options)
            : store.remove({ id: 'old' }, options)
        respond[0]({ ok: true, data: [{ id: 'old' }] })
        await flushPromises()
        const current = store.read({}, { ...options, keepAlive: true })
        previous.cleanup()
        store.cleanUp()
        respond[1]({ ok: true, data: [{ id: 'new' }] })
        await current
        expect(current.item.value?.id).toBe('new')
    })

    it('does not let a disposed scope disable another action that joined under the same name', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, cleanUp } = defineStoreRepository<Entity>(repository, 'dispose-same-name')()
        const scope = effectScope()
        const first = scope.run(() => read({}, { name: 'q' }))!
        const second = read({}, { name: 'q', keepAlive: true })
        scope.stop()
        cleanUp()
        expect(respond).toHaveLength(1)
        respond[0]({ ok: true, data: [{ id: 'shared' }] })
        await Promise.all([first, second])
        expect(second.item.value?.id).toBe('shared')
    })

    it.each(['success', 'error'])('keeps the same-name successor when the previous %s is awaited', async (outcome) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const { read, hashes, cleanUp } = defineStoreRepository<Entity>(repository, `release-previous-${outcome}`)()
        const first = read({ page: 1 }, { name: 'q' })
        const [key] = hashes.keys()
        let next: typeof first | undefined
        const stop = watch(() => hashes.get(key), () => {
            stop()
            next = read({ page: 2 }, { name: 'q', keepAlive: true })
        }, { flush: 'sync' })
        if (outcome === 'success') {
            respond[0]({ ok: true, data: [{ id: 'first' }] })
        }
        else {
            fail[0](new Error('First request failed'))
        }
        expect((await first).isSuccess).toBe(outcome === 'success')
        cleanUp()
        respond[1]({ ok: true, data: [{ id: 'next' }] })
        expect((await next)?.item?.id).toBe('next')
        expect(next?.query.value?.enabled).toBe(true)
        expect(next?.item.value?.id).toBe('next')
    })

    it.each([false, true])('keeps a query reset by a synchronous refresh watcher detached (shared: %s)', async (shared) => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, hashes } = defineStoreRepository<Entity>(repository, `reset-refresh-${shared}`)()
        const params = { page: 1 }
        const first = read(params, { name: 'first', keepAlive: true })
        respond[0]({ ok: true, data: [{ id: 'initial' }] })
        await first
        const other = { name: 'other', keepAlive: true }
        if (shared) {
            await read(params, other)
        }
        const [key] = hashes.keys()
        const stop = watch(() => hashes.get(key), (entry) => {
            if (entry?.promise) {
                first.reset()
            }
        }, { flush: 'sync' })
        const refresh = first.execute(true)
        stop()
        respond[1]({ ok: true, data: [{ id: 'refreshed' }] })
        expect((await refresh).item?.id).toBe('refreshed')
        expect(hashes.has(key)).toBe(shared)

        const later = read(params, other)
        if (!shared) {
            respond[2]({ ok: true, data: [{ id: 'later' }] })
        }
        expect((await later).item?.id).toBe(shared ? 'refreshed' : 'later')
        expect(first.data.value).toEqual([])
        expect(first.query.value?.storeHashes.size).toBe(0)
        expect(hashes.get(key)?.storeQueries.has('first')).toBe(false)
    })

    it.each([false, true])('clears both existing and pending pages on a synchronous reset (group: %s)', async (group) => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, hashes } = defineStoreRepository<Entity>(repository, `reset-page-${group}`)()
        const first = read({ page: 1 }, { name: 'pages', keepAlive: true, group })
        respond[0]({ ok: true, data: [{ id: 'first' }] })
        await first
        const stop = watch(() => hashes.size, (size) => {
            if (size === 2) {
                first.reset()
            }
        }, { flush: 'sync' })
        const second = first.execute({ page: 2 })
        stop()
        respond[1]({ ok: true, data: [{ id: 'second' }] })
        expect((await second).item?.id).toBe('second')
        expect(hashes.size).toBe(0)
        expect(first.query.value?.storeHashes.size).toBe(0)
        expect(first.data.value).toEqual([])
    })

    it.each([false, true])('detaches an old hash before synchronous cleanup (shared: %s)', async (shared) => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, queries, hashes, cleanUp } = defineStoreRepository<Entity>(repository, `sync-unlink-${shared}`)()
        const options = { name: 'q', keepAlive: true }
        const first = read({ page: 1 }, options)
        respond[0]({ ok: true, data: [{ id: 'first' }] })
        await first
        if (shared) {
            await read({ page: 1 }, { name: 'other', keepAlive: true })
        }
        const [firstKey] = hashes.keys()
        const stop = watch(() => queries.get('q'), () => cleanUp(), { flush: 'sync' })
        const next = read({ page: 2 }, options)
        stop()
        respond[1]({ ok: true, data: [{ id: 'second' }] })
        expect((await next).item?.id).toBe('second')
        expect(hashes.has(firstKey)).toBe(shared)

        const revisit = read({ page: 1 })
        expect(respond).toHaveLength(shared ? 2 : 3)
        if (!shared) {
            respond[2]({ ok: true, data: [{ id: 'fresh' }] })
        }
        expect((await revisit).item?.id).toBe(shared ? 'first' : 'fresh')
    })

    it('keeps both pages when a hash watcher appends to the same named group', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, hashes } = defineStoreRepository<Entity>(repository, 'sync-hash-group')()
        const options = { name: 'pages', group: true, keepAlive: true }
        const first = read({ page: 1 }, options)
        respond[0]({ ok: true, data: [{ id: '1' }] })
        await first
        const cached = read({ page: 2 })
        respond[1]({ ok: true, data: [{ id: 'cached' }] })
        await cached
        const [, key] = hashes.keys()
        let third: typeof first | undefined
        const stop = watch(() => hashes.get(key), () => {
            third = read({ page: 3 }, options)
        }, { flush: 'sync' })
        const second = read({ page: 2 }, { ...options, persistence: 0 })
        stop()
        expect(respond).toHaveLength(4)
        respond[2]({ ok: true, data: [{ id: '2' }] })
        await second
        respond[3]({ ok: true, data: [{ id: '3' }] })
        expect((await third)?.data.map(row => row.id)).toEqual(['1', '2', '3'])
        expect(first.data.value.map(row => row.id)).toEqual(['1', '2', '3'])
    })

    it.each(['success', 'error'])('keeps the original %s if a refresh runs before the joiner resumes', async (outcome) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const send = repository.read
        const original = send()
        repository.read = (params, options) => options?.key === 'original' ? original : send(params, options)
        const { read } = defineStoreRepository<Entity>(repository, `refresh-before-joiner-${outcome}`)()
        const params = { page: 1 }
        const owner = read(params, { repositoryOptions: { key: 'original' } })
        let refresh: typeof owner | undefined
        const startRefresh = () => {
            refresh = read(params, { persistence: 0, repositoryOptions: { key: false } })
        }
        // The repository callback runs after the owner but before the joiner.
        original.responsePromise.then(startRefresh, startRefresh)
        const joined = read(params)
        if (outcome === 'success') {
            respond[0]({ ok: true, data: [{ id: 'first' }] })
        }
        else {
            fail[0](new Error('First request failed'))
        }
        const [sent, received] = await Promise.all([owner, joined])
        expect(refresh?.isLoading.value).toBe(true)
        expect(received.isSuccess).toBe(outcome === 'success')
        expect(received.isError).toBe(outcome === 'error')
        expect(received.item).toEqual(sent.item)
        expect(received.error).toBe(sent.error)
        respond[1]({ ok: true, data: [{ id: 'fresh' }] })
        expect((await refresh)?.item?.id).toBe('fresh')
        expect(joined.item.value?.id).toBe('fresh')
    })

    it.each([
        { reset: true, success: true },
        { reset: true, success: false },
        { reset: false, success: true },
        { reset: false, success: false },
    ])('keeps the awaited read when a watcher unlinks it during publication: %o', async ({ reset, success }) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const { read, hashes } = defineStoreRepository<Entity>(repository, `sync-unlink-${reset}-${success}`)()
        const options = { name: 'q', keepAlive: true }
        const owner = read({ page: 1 }, options)
        const joined = read({ page: 1 }, options)
        const [key] = hashes.keys()
        let next: typeof owner | undefined
        const stop = watch(() => hashes.get(key), () => {
            stop()
            if (reset) {
                owner.reset()
            }
            else {
                next = read({ page: 2 }, options)
            }
        }, { flush: 'sync' })
        const error = new Error('First request failed')
        if (success) {
            respond[0]({ ok: true, data: [{ id: 'first' }], metadata: { total: 5 } })
        }
        else {
            fail[0](error)
        }
        for (const snapshot of await Promise.all([owner, joined])) {
            expect(snapshot.aborted).toBe(false)
            expect(snapshot.isSuccess).toBe(success)
            expect(snapshot.isError).toBe(!success)
            expect(snapshot.error).toBe(success ? undefined : error)
            expect(snapshot.item?.id).toBe(success ? 'first' : undefined)
            expect(snapshot.metadata?.total).toBe(success ? 5 : undefined)
            expect(snapshot.query?.params).toEqual({ page: 1 })
            expect(snapshot.query?.storeHashes.has(key)).toBe(true)
        }
        if (reset) {
            expect(owner.data.value).toEqual([])
            expect(hashes.size).toBe(0)
        }
        else {
            expect(next?.isLoading.value).toBe(true)
            respond[1]({ ok: true, data: [{ id: 'second' }] })
            expect((await next)?.item?.id).toBe('second')
            expect(owner.item.value?.id).toBe('second')
        }
    })

    it('keeps a validated result if an item watcher resets the query during normalization', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, getItemByKey, hashes } = defineStoreRepository<Entity>(repository, 'sync-item-reset')()
        const owner = read({ page: 1 })
        const stop = watch(getItemByKey('first'), (row) => {
            if (row) {
                owner.reset()
            }
        }, { flush: 'sync' })
        respond[0]({ ok: true, data: [{ id: 'first' }, { id: 'second' }] })
        const snapshot = await owner
        stop()
        expect(snapshot.isSuccess).toBe(true)
        expect(snapshot.data.map(row => row.id)).toEqual(['first', 'second'])
        expect(snapshot.query?.params).toEqual({ page: 1 })
        expect(hashes.size).toBe(0)
        expect(owner.data.value).toEqual([])
        expect(getItemByKey('second').value).toBeUndefined()
    })

    it.each(['success', 'error'])('keeps the settled %s when a later promise callback resets the query', async (outcome) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const { read, hashes } = defineStoreRepository<Entity>(repository, `reset-after-${outcome}`)()
        const owner = read({ page: 1 })
        const joined = read({ page: 1 })
        const [hash] = hashes.values()
        const reset = () => {
            owner.reset()
            joined.reset()
        }
        hash.promise!.then(reset, reset)
        const error = new Error('Request failed')
        if (outcome === 'success') {
            respond[0]({ ok: true, data: [{ id: 'settled' }], metadata: { total: 7 } })
        }
        else {
            fail[0](error)
        }
        for (const snapshot of await Promise.all([owner, joined])) {
            expect(snapshot.aborted).toBe(false)
            expect(snapshot.isSuccess).toBe(outcome === 'success')
            expect(snapshot.isError).toBe(outcome === 'error')
            expect(snapshot.error).toBe(outcome === 'error' ? error : undefined)
            expect(snapshot.item?.id).toBe(outcome === 'success' ? 'settled' : undefined)
            expect(snapshot.query?.storeHashes.size).toBe(1)
        }
        expect(owner.data.value).toEqual([])
        expect(joined.isError.value).toBe(false)
        expect(hashes.size).toBe(0)
    })

    it('does not abort an already settled read when a later callback executes it again', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, hashes } = defineStoreRepository<Entity>(repository, 'execute-after-settlement')()
        const first = read({ page: 1 }, { keepAlive: true })
        const [hash] = hashes.values()
        let next: ReturnType<typeof first.execute> | undefined
        hash.promise!.then(() => {
            next = first.execute({ page: 2 })
        })
        respond[0]({ ok: true, data: [{ id: 'first' }] })
        expect(await first).toMatchObject({ aborted: false, isSuccess: true, item: { id: 'first' } })
        respond[1]({ ok: true, data: [{ id: 'next' }] })
        expect((await next)?.item?.id).toBe('next')
        expect(first.item.value?.id).toBe('next')
    })

    it('publishes a large snapshot and allows a subsequent refresh', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, hashes } = defineStoreRepository<Entity>(repository, 'large-read')()
        const owner = read({}, { keepAlive: true })
        const rows = Array.from({ length: 200_000 }, (_, index) => ({ id: String(index) }))
        respond[0]({ ok: true, data: rows })
        const snapshot = await owner
        expect(snapshot.data).toHaveLength(rows.length)
        expect(snapshot.data.at(-1)?.id).toBe('199999')
        expect(owner.isLoading.value).toBe(false)
        expect(owner.isSuccess.value).toBe(true)
        expect([...hashes.values()][0].promise).toBeUndefined()

        const refresh = owner.execute(true)
        expect(respond).toHaveLength(2)
        respond[1]({ ok: true, data: [{ id: 'fresh' }] })
        expect((await refresh).item?.id).toBe('fresh')
    }, 15_000)

    it.each([false, true])('keeps separate fallbacks when a later refresh reuses a displaced promise (directory: %s)', async (directory) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const { read } = defineStoreRepository<Entity>(repository, `read-reused-promise-${directory}`)()
        const params = { page: 1 }
        const options = { directory, persistence: 0 }
        const cached = read(params, options)
        respond[0]({ ok: true, data: [{ id: 'initial' }], metadata: { total: 1 } })
        await cached

        const send = repository.read
        const shared = send()
        repository.read = (params, options) => options?.key === 'shared' ? shared : send(params, options)
        const reuse = { ...options, repositoryOptions: { key: 'shared' } }
        const first = read(params, reuse)
        const firstJoiner = read(params, { directory })
        const middle = read(params, options)
        respond[2]({ ok: true, data: [{ id: 'updated' }], metadata: { total: 2 } })
        await middle
        const latest = read(params, reuse)
        const latestJoiner = read(params, { directory })
        const error = new Error('Shared request failed')
        fail[1](error)

        for (const result of await Promise.all([first, firstJoiner])) {
            expect(result.error).toBe(error)
            expect(result.item?.id).toBe('initial')
            expect(result.metadata?.total).toBe(1)
        }
        for (const result of await Promise.all([latest, latestJoiner])) {
            expect(result.error).toBe(error)
            expect(result.item?.id).toBe('updated')
            expect(result.metadata?.total).toBe(2)
        }
        expect(latest.isLoading.value).toBe(false)
        expect(latest.item.value?.id).toBe('updated')
        expect(latest.error.value).toBe(error)
    })

    it.each([false, true])('retains the original fallback for a displaced failed refresh (directory: %s)', async (directory) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const { read } = defineStoreRepository<Entity>(repository, `displaced-fallback-${directory}`)()
        const params = { page: 1 }
        const cached = read(params, { directory })
        respond[0]({ ok: true, data: [{ id: 'cached' }], metadata: { total: 5 } })
        await cached
        const options = { directory, persistence: 0, repositoryOptions: { key: false } }
        const owner = read(params, options)
        const joined = read(params, { directory })
        const latest = read(params, options)
        const error = new Error('Refresh failed')
        fail[1](error)
        for (const result of await Promise.all([owner, joined])) {
            expect(result.error).toBe(error)
            expect(result.data).toEqual([{ id: 'cached' }])
            expect(result.metadata).toEqual({ total: 5 })
        }
        expect(latest.isLoading.value).toBe(true)
        expect(latest.isError.value).toBe(false)
        respond[2]({ ok: true, data: [{ id: 'new' }], metadata: { total: 9 } })
        expect((await latest).item?.id).toBe('new')
        expect(joined.item.value?.id).toBe('new')
    })

    it.each([false, true])('preserves cached rows and metadata for a failed refresh joiner (directory: %s)', async (directory) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const { read, hashes } = defineStoreRepository<Entity>(repository, `refresh-retained-${directory}`)()
        const params = { page: 1 }
        const cached = read(params, { directory })
        respond[0]({ ok: true, data: [{ id: 'cached' }], metadata: { total: 5 } })
        await cached

        const owner = read(params, { directory, persistence: 0 })
        let refresh: typeof owner | undefined
        const [hash] = hashes.values()
        hash.promise!.catch(() => {
            refresh = read(params, { directory, persistence: 0 })
        })
        const joined = read(params, { directory })
        const error = new Error('Refresh failed')
        fail[1](error)
        const [sent, received] = await Promise.all([owner, joined])
        expect(refresh?.isLoading.value).toBe(true)
        for (const snapshot of [sent, received]) {
            expect(snapshot.error).toBe(error)
            expect(snapshot.data).toEqual([{ id: 'cached' }])
            expect(snapshot.metadata).toEqual({ total: 5 })
        }
        respond[2]({ ok: true, data: [{ id: 'fresh' }] })
        expect((await refresh)?.item?.id).toBe('fresh')
        expect(received.item?.id).toBe('cached')
    })

    it.each(['success', 'error'])('waits for the owner when a synchronous watcher joins a refresh ending in %s', async (outcome) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const { read, hashes } = defineStoreRepository<Entity>(repository, `sync-join-${outcome}`)()
        const params = { page: 1 }
        const cached = read(params)
        respond[0]({ ok: true, data: [{ id: 'cached' }] })
        await cached
        const [key] = hashes.keys()
        let joined: typeof cached | undefined
        let loadingEntries = 0
        const stop = watch(() => hashes.get(key), (entry) => {
            if (entry?.promise) {
                loadingEntries++
                // Bound re-entry so a regression fails the assertion instead of overflowing the stack.
                if (loadingEntries === 1) {
                    joined = read(params)
                }
            }
        }, { flush: 'sync' })
        const owner = read(params, { persistence: 0 })
        expect(respond).toHaveLength(2)
        if (outcome === 'success') {
            respond[1]({ ok: true, data: [{ id: 'fresh' }] })
        }
        else {
            fail[1](new Error('Refresh failed'))
        }
        const [sent, received] = await Promise.all([owner, joined])
        stop()
        expect(loadingEntries).toBe(1)
        expect(received?.isSuccess).toBe(outcome === 'success')
        expect(received?.isError).toBe(outcome === 'error')
        expect(received?.error).toBe(sent.error)
        expect(received?.data).toEqual(sent.data)
    })

    it('keeps the hash identity when the repository returns the same request or the store serves a cache hit', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const shared = repository.read()
        repository.read = () => shared
        const { read, hashes, cleanUp } = defineStoreRepository<Entity>(repository, 'read-subscriber-identity')()
        const params = { page: 1 }
        const owner = read(params)
        const [key] = hashes.keys()
        const loading = hashes.get(key)
        const joined = read(params, { persistence: 0 })
        expect(hashes.get(key)).toBe(loading)
        respond[0]({ ok: true, data: [{ id: '1' }] })
        await Promise.all([owner, joined])

        const settled = hashes.get(key)
        const cached = read(params, { keepAlive: true })
        expect(hashes.get(key)).toBe(settled)
        cleanUp()
        expect(cached.item.value?.id).toBe('1')
    })

    it('keeps the settled row if another hash updates the same item before callers resume', async () => {
        type Row = { id: string, value: string }
        const { repository, respond } = manualRepository<Row>()
        const { read, getItemByKey } = defineStoreRepository<Row>(repository, 'shared-item-snapshots')()
        const owner = read({ page: 1 })
        const joined = read({ page: 1 })
        const other = read({ page: 2 })
        respond[0]({ ok: true, data: [{ id: 'shared', value: 'first' }] })
        respond[1]({ ok: true, data: [{ id: 'shared', value: 'second' }] })
        const [sent, received, latest] = await Promise.all([owner, joined, other])
        expect(sent.item?.value).toBe('first')
        expect(received.item?.value).toBe('first')
        expect(latest.item?.value).toBe('second')
        expect(getItemByKey('shared').value?.value).toBe('second')
        expect(owner.item.value?.value).toBe('second')
    })

    it.each([false, true])('keeps a coherent fallback when a row watcher interrupts a refresh (displaced: %s)', async (displaced) => {
        type Row = { id: string, version: number }
        const { repository, respond, fail } = manualRepository<Row>()
        const store = defineStoreRepository<Row>(repository, `read-coherent-${displaced}`)()
        const rows = (version: number) => [{ id: 'a', version }, { id: 'b', version }]
        const first = store.read({}, { keepAlive: true })
        respond[0]({ ok: true, data: rows(1), metadata: { version: 1 } })
        await first
        const refresh = first.execute(true)
        let replacement: typeof first | undefined
        const stop = watch(store.getItemByKey('a'), () => {
            stop()
            replacement = store.read({}, { persistence: 0, keepAlive: true })
        }, { flush: 'sync' })
        respond[1]({ ok: true, data: rows(2), metadata: { version: 2 } })
        expect((await refresh).data).toEqual(rows(2))
        const latest = displaced ? store.read({}, { persistence: 0 }) : undefined
        fail[2](new Error('Refresh failed'))
        const result = await replacement
        expect(result?.isError).toBe(true)
        expect(result?.data).toEqual(rows(1))
        expect(result?.metadata).toEqual({ version: 1 })
        expect(first.data.value).toEqual(rows(1))
        if (latest) {
            respond[3]({ ok: true, data: rows(3) })
            await latest
            expect(first.data.value).toEqual(rows(3))
        }
    })

    it('stops normalizing rows when an item watcher replaces the read', async () => {
        type Row = { id: string, value: string }
        const { repository, respond } = manualRepository<Row>()
        const { read, getItemByKey } = defineStoreRepository<Row>(repository, 'sync-stop-normalizing')()
        const other = read({ page: 1 }, { keepAlive: true })
        respond[0]({ ok: true, data: [{ id: 'shared', value: 'cached' }] })
        await other
        const owner = read({ page: 2 })
        let refresh: typeof owner | undefined
        const stop = watch(getItemByKey('trigger'), () => {
            refresh = read({ page: 2 }, { persistence: 0 })
        }, { flush: 'sync' })
        respond[1]({ ok: true, data: [{ id: 'trigger', value: 'first' }, { id: 'shared', value: 'stale' }] })
        const snapshot = await owner
        stop()
        expect(snapshot.data.map(row => row.value)).toEqual(['first', 'stale'])
        expect(refresh?.isLoading.value).toBe(true)
        expect(other.item.value?.value).toBe('cached')
        respond[2]({ ok: true, data: [{ id: 'other', value: 'fresh' }] })
        await refresh
        expect(getItemByKey('shared').value?.value).toBe('cached')
    })

    it('an awaited read keeps the shared request of a later execution', async () => {
        fetchMock.mockResponse((request: Request) => JSON.stringify([{ id: requestedId(request) }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-awaited-keeps-later-request',
        )
        const { read } = useStore()
        // no owner: awaiting releases the query once the first execution ends
        const first = read({ id: '1' })
        const later = first.execute({ id: '2' })
        const other = read({ id: '2' })
        await first
        // the other query moves on, the later execution still waits
        other.execute({ id: '3' })
        const { aborted, isSuccess, item } = await later
        expect(aborted).toBe(false)
        expect(isSuccess).toBe(true)
        expect(item?.id).toBe('2')
    })

    it('a joining read cleaned up while waiting stays disabled when the request ends', async () => {
        fetchMock.mockResponse((request: Request) => JSON.stringify([{ id: requestedId(request) }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-join-cleaned-up-stays-disabled',
        )
        const { read, getQueryByName } = useStore()
        const first = read({ id: '1' })
        const scope = effectScope()
        scope.run(() => read({ id: '1' }, { name: 'joined' }))
        scope.stop()
        first.execute({ id: '2' })
        await flushPromises()
        // a clean up never aborts a request: the joined one still runs
        expect(sentRequests()).toEqual([
            { id: '1', aborted: false },
            { id: '2', aborted: false },
        ])
        expect(getQueryByName('joined').value?.enabled).toBe(false)
    })

    it.each(['failure', 'success', 'empty response', 'missing key'])(
        'an older %s leaves a newer read on the same hash pending and joinable',
        async (outcome) => {
            const { repository, respond, fail } = manualRepository<Entity>()
            const { read, getItemByKey } = defineStoreRepository<Entity>(
                repository,
                `read-overlap-${outcome}`,
            )()
            const options = { persistence: 0, repositoryOptions: { key: false } }
            const first = read({ id: '1' }, options)
            const firstJoiner = read({ id: '1' })
            const latest = read({ id: '1' }, options)

            if (outcome === 'failure') {
                fail[0](new Error('Network failure'))
            }
            else if (outcome === 'success') {
                respond[0]({ ok: true, data: [{ id: 'stale' }] })
            }
            else if (outcome === 'empty response') {
                respond[0]({ ok: true })
            }
            else {
                respond[0]({ ok: true, data: [{ id: '' }] })
            }
            const snapshots = await Promise.all([first, firstJoiner])
            expect(latest.isLoading.value).toBe(true)
            expect(latest.isError.value).toBe(false)
            expect(getItemByKey('stale').value).toBeUndefined()
            for (const snapshot of snapshots) {
                expect(snapshot.isSuccess).toBe(outcome === 'success')
                expect(snapshot.isError).toBe(outcome !== 'success')
                expect(snapshot.item?.id).toBe(outcome === 'success' ? 'stale' : undefined)
            }

            const joined = read({ id: '1' })
            expect(respond).toHaveLength(2)
            respond[1]({ ok: true, data: [{ id: 'fresh' }] })
            expect((await latest).item?.id).toBe('fresh')
            expect((await joined).item?.id).toBe('fresh')
        },
    )

    it.each(['success', 'error'])('keeps a read started by a synchronous %s watcher', async (outcome) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const { read, getItemByKey } = defineStoreRepository<Entity>(repository, `read-sync-${outcome}`)()
        const params = { page: 1 }
        const first = read(params)
        const firstJoiner = read(params)
        let next: typeof first | undefined
        const stop = watch(outcome === 'success' ? first.isSuccess : first.isError, (ready) => {
            if (ready) {
                next = read(params, { persistence: 0, repositoryOptions: { key: false } })
            }
        }, { flush: 'sync' })

        if (outcome === 'success') {
            respond[0]({ ok: true, data: [{ id: 'first' }] })
        }
        else {
            fail[0](new Error('First request failed'))
        }
        const snapshots = await Promise.all([first, firstJoiner])
        stop()
        expect(next?.isLoading.value).toBe(true)
        const joined = read(params)
        expect(respond).toHaveLength(2)
        respond[1]({ ok: true, data: [{ id: 'fresh' }] })
        expect((await next)?.item?.id).toBe('fresh')
        expect((await joined).item?.id).toBe('fresh')
        expect(next?.isLoading.value).toBe(false)
        expect(next?.isSuccess.value).toBe(true)
        expect(next?.item.value?.id).toBe('fresh')
        expect(getItemByKey('fresh').value?.id).toBe('fresh')
        const cached = read(params)
        expect(respond).toHaveLength(2)
        expect((await cached).item?.id).toBe('fresh')
        for (const snapshot of snapshots) {
            expect(snapshot.isSuccess).toBe(outcome === 'success')
            expect(snapshot.isError).toBe(outcome === 'error')
            expect(snapshot.item?.id).toBe(outcome === 'success' ? 'first' : undefined)
        }
    })

    it.each([false, true])('keeps a read from a synchronous item watcher after cleanup (replace: %s)', async (replace) => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, getItemByKey, cleanUp } = defineStoreRepository<Entity>(repository, `read-sync-item-${replace}`)()
        const params = { page: 1 }
        const first = read(params)
        let next: typeof first | undefined
        const stop = watch(getItemByKey('first'), () => {
            next = read(params, { keepAlive: true, persistence: replace ? 0 : 60_000 })
        }, { flush: 'sync' })
        respond[0]({ ok: true, data: [{ id: 'first' }] })
        expect((await first).item?.id).toBe('first')
        stop()
        expect(respond).toHaveLength(replace ? 2 : 1)
        if (replace) {
            respond[1]({ ok: true, data: [{ id: 'fresh' }] })
        }
        const expected = replace ? 'fresh' : 'first'
        expect((await next)?.item?.id).toBe(expected)
        cleanUp()
        expect(next?.item.value?.id).toBe(expected)
        expect(getItemByKey(expected).value?.id).toBe(expected)
    })

    it.each(['original', ''])('keeps results per hash when reads share a promise for id "%s"', async (id) => {
        const { repository, respond } = manualRepository<Entity>()
        const send = repository.read
        const shared = send()
        repository.read = (params, options) => options?.key === 'shared' ? shared : send(params, options)
        const { read, getItemByKey } = defineStoreRepository<Entity>(repository, `read-shared-hashes-${id}`)()
        const params = { page: 1 }
        const options = { repositoryOptions: { key: 'shared' } }
        const normalized = read(params, options)
        const directory = read(params, { ...options, directory: true })
        const joined = read(params, options)
        const joinedDirectory = read(params, { ...options, directory: true })
        const latest = read(params, { persistence: 0 })
        const latestDirectory = read(params, { directory: true, persistence: 0 })

        respond[0]({ ok: true, data: [{ id }] })
        for (const result of await Promise.all([normalized, joined])) {
            expect(result.isSuccess).toBe(id !== '')
            expect(result.isError).toBe(id === '')
            expect(result.item?.id).toBe(id || undefined)
        }
        for (const result of await Promise.all([directory, joinedDirectory])) {
            expect(result.isSuccess).toBe(true)
            expect(result.item?.id).toBe(id)
        }
        expect(getItemByKey(id).value).toBeUndefined()
        expect(latest.isLoading.value).toBe(true)
        expect(latestDirectory.isLoading.value).toBe(true)

        respond[1]({ ok: true, data: [{ id: 'new' }] })
        respond[2]({ ok: true, data: [{ id: 'standalone' }] })
        expect((await latest).item?.id).toBe('new')
        expect((await latestDirectory).item?.id).toBe('standalone')
    })

    it('keeps directory rows first in a named group with both read modes', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, getItemByKey } = defineStoreRepository<Entity>(repository, 'read-mixed-group')()
        const options = { name: 'mixed', group: true, keepAlive: true }
        const normalized = read({ page: 1 }, options)
        respond[0]({ ok: true, data: [{ id: 'cached' }] })
        await normalized

        const directory = read({ page: 1 }, { ...options, directory: true })
        respond[1]({ ok: true, data: [{ id: 'standalone' }] })
        const snapshot = await directory
        expect(snapshot.data.map(row => row.id)).toEqual(['standalone', 'cached'])
        expect(snapshot.item?.id).toBe('standalone')
        expect(normalized.data.value).toEqual(snapshot.data)
        expect(normalized.item.value?.id).toBe('standalone')
        expect(getItemByKey('standalone').value).toBeUndefined()
    })

    it.each([false, true])('keeps displaced rows in their original mode (directory: %s)', async (directory) => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, getItemByKey } = defineStoreRepository<Entity>(repository, `read-mixed-overlap-${directory}`)()
        const group = { name: 'mixed', group: true, keepAlive: true }
        const first = read({ page: 1 }, group)
        respond[0]({ ok: true, data: [{ id: 'n1' }] })
        await first
        const standalone = read({ page: 1 }, { ...group, directory: true })
        respond[1]({ ok: true, data: [{ id: 'd1' }] })
        await standalone

        const page = read({ page: 2 }, { ...group, directory })
        const replacement = read({ page: 2 }, { persistence: 0, directory })
        respond[2]({ ok: true, data: [{ id: 'old' }] })
        const snapshot = await page
        expect(snapshot.data.map(row => row.id)).toEqual(directory ? ['d1', 'old', 'n1'] : ['d1', 'n1', 'old'])
        expect(snapshot.item?.id).toBe('d1')
        expect(getItemByKey('old').value).toBeUndefined()

        respond[3]({ ok: true, data: [{ id: 'new' }] })
        await replacement
        expect(first.data.value.map(row => row.id)).toEqual(directory ? ['d1', 'new', 'n1'] : ['d1', 'n1', 'new'])
        expect(first.item.value?.id).toBe('d1')
    })

    it('keeps a displaced page in group order without caching its rows', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const { read, getItemByKey } = defineStoreRepository<Entity>(repository, 'read-group-overlap')()
        const group = read({ page: 1 }, { group: true, keepAlive: true })
        respond[0]({ ok: true, data: [{ id: 'first' }] })
        await group

        const secondPage = group.execute({ page: 2 }, { key: false })
        const replacement = read({ page: 2 }, { persistence: 0, repositoryOptions: { key: false } })
        const thirdPage = group.execute({ page: 3 })
        respond[3]({ ok: true, data: [{ id: 'third' }] })
        await thirdPage
        respond[1]({ ok: true, data: [{ id: 'old' }] })
        const snapshot = await secondPage
        expect(snapshot.data.map(row => row.id)).toEqual(['first', 'old', 'third'])
        expect(snapshot.item?.id).toBe('first')
        expect(getItemByKey('old').value).toBeUndefined()
        expect(group.data.value.map(row => row.id)).toEqual(['first', 'third'])
        expect(replacement.isLoading.value).toBe(true)

        respond[2]({ ok: true, data: [{ id: 'new' }] })
        await replacement
        expect(group.data.value.map(row => row.id)).toEqual(['first', 'new', 'third'])
    })

    it('a late response cannot replace the item of a completed newer read', async () => {
        type Item = { id: string, value: string }
        const { repository, respond } = manualRepository<Item>()
        const { read, getItemByKey } = defineStoreRepository<Item>(repository, 'read-late-response')()
        const first = read({ id: '1' })
        const latest = read({ id: '1' }, { persistence: 0 })
        respond[1]({ ok: true, data: [{ id: '1', value: 'fresh' }] })
        await latest
        respond[0]({ ok: true, data: [{ id: '1', value: 'stale' }] })
        expect((await first).item?.value).toBe('stale')
        expect(latest.item.value?.value).toBe('fresh')
        expect(getItemByKey('1').value?.value).toBe('fresh')
    })

    it('a newer request on a shared hash still runs for the other queries when its own moves on', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const useStore = defineStoreRepository<Entity>(
            repository,
            'read-shared-newer-request',
        )
        const { read } = useStore()
        const first = read({ id: '1' })
        // joins the request of the first query
        const second = read({ id: '1' })
        // persistence 0: sends a newer request on the same hash
        const third = read({ id: '1' }, { persistence: 0 })
        // the first request ends as aborted, as a network failure can
        respond[0]({ ok: false, aborted: true })
        await flushPromises()
        third.execute({ id: '3' })
        await flushPromises()
        expect(first.isLoading.value).toBe(true)
        respond[1]({ ok: true, data: [{ id: '1' }] })
        expect((await third).aborted).toBe(true)
        expect(first.item.value?.id).toBe('1')
        expect(second.item.value?.id).toBe('1')
    })

    it('aborts the requests that no query shows any more', async () => {
        const aborted: string[] = []
        const send = vi.fn(({ id }: { id?: string } = {}) => {
            const name = `${id}${send.mock.calls.length}`
            return { responsePromise: new Promise(() => {}), abort: () => aborted.push(name) }
        })
        const remove = () => ({ responsePromise: Promise.resolve({ ok: true }) })
        const repository = { read: send, remove } as unknown as Repository<Entity>
        const store = defineStoreRepository<Entity>(repository, 'read-abort-hidden', { defaultPersistence: 0 })()
        // Two components follow the same params: the second request replaces the first.
        const queries = [store.read({ id: 'a' }), store.read({ id: 'a' })]
        queries.forEach(query => void query.execute({ id: 'b' }))
        expect(aborted).toEqual(['a1', 'a2'])
        // The last request is the one both show, until a reload replaces it.
        await store.remove({ id: 'x' })
        void queries[1].execute({ id: 'b' })
        expect(aborted).toEqual(['a1', 'a2', 'b4'])
        // An unmounted component no longer shows its params.
        store.read({ id: 'c' }).cleanup()
        const mounted = store.read({ id: 'c' })
        void mounted.execute({ id: 'd' })
        expect(aborted).toEqual(['a1', 'a2', 'b4', 'c7'])
    })

    it('two queries that reach the params of an aborted request get their rows', async () => {
        fetchMock.mockResponse(async (request: Request) => {
            await new Promise(resolve => setTimeout(resolve, 5))
            return JSON.stringify([{ id: new URL(request.url).searchParams.get('team')! }])
        })
        const { read } = defineStoreRepository<Entity>(repositoryHttp, 'read-aborted-twice', { defaultPersistence: 0 })()
        const first = read({ team: 'b' })
        const others = [read({ team: 'a' }), read({ team: 'a' })]
        first.execute({ team: 'a' })
        // The aborted request has not settled yet.
        await Promise.all(others.map(query => query.execute({ team: 'b' })))
        expect(others.map(query => query.item.value?.id)).toEqual(['b', 'b'])
        expect((await first.execute()).item?.id).toBe('a')
    })

    it('thenable assimilation runs one request and leaves no thenable in the store', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-await-assimilation',
        )
        const store = useStore()
        const result = store.read({ id: '1' })
        // in flight a read holds its native `responsePromise`, never the awaitable
        expect(foreignThenables(store)).toEqual([])
        const [direct, resolved, returned] = await Promise.all([
            result,
            Promise.resolve(result),
            (async () => result)(),
        ])
        expect(await result).toBe(direct)
        expect(resolved).toBe(direct)
        expect(returned).toBe(direct)
        expect(direct.item?.id).toBe('1')
        expect('then' in direct).toBe(false)
        expect(fetchMock.mock.calls).toHaveLength(1)
        expect(foreignThenables(store)).toEqual([])
    })

    it('an awaited read with no owner releases its query and items once it settles', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-await-release',
        )
        const store = useStore()
        // no component and no effect scope, as in an event handler
        const { isSuccess } = await store.read({ id: '1' }, { name: 'q' })
        expect(isSuccess).toBe(true)
        expect(store.getQueryByName('q').value?.enabled).toBe(false)
        store.cleanUp()
        expect(store.getQueryByName('q').value).toBeUndefined()
        expect(store.items.size).toBe(0)
    })

    it('a read owned by an effect scope is cleaned up when the scope is disposed', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'read-scope-dispose',
        )
        const { read, getQueryByName } = useStore()
        const scope = effectScope()
        const result = scope.run(() => read({ id: '1' }, { name: 'q' }))!
        await result
        // awaiting does not release a query that has an owner
        expect(getQueryByName('q').value?.enabled).toBe(true)
        scope.stop()
        expect(getQueryByName('q').value?.enabled).toBe(false)
    })

    it('the ReadProvider instance is not thenable', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '12345' }]))
        const wrapper = mountWithPinia(ReadProvider)
        await flushPromises()
        const provider = wrapper.findComponent({
            name: 'StoreRepositoryReadProvider',
        })
        expect(provider.exists()).toBe(true)
        expect(typeof (provider.vm as any).execute).toBe('function')
        expect((provider.vm as any).then).toBeUndefined()
        expect(fetchMock.mock.calls).toHaveLength(1)
    })

    it.each([
        ['the default persistence', {}, {}],
        ['no persistence', { defaultPersistence: 0 }, {}],
        ['a key of its own', {}, { repositoryOptions: { key: 'own' } }],
    ])('does not join a request sent before a write, with %s', async (name, storeOptions, readOptions) => {
        const rows = [{ id: '1' }, { id: '2' }]
        const lists: (() => void)[] = []
        fetchMock.mockResponse((request: Request) => {
            if (request.method === 'DELETE') {
                rows.pop()
                // The server can apply a write and still answer with an error.
                return { status: 500 }
            }
            const body = JSON.stringify(rows)
            return new Promise<string>(resolve => lists.push(() => resolve(body)))
        })
        const store = defineStoreRepository<Entity>(repositoryHttp, `read-after-write-${name}`, storeOptions)()
        const options = { keepAlive: true, ...readOptions }
        const list = store.read({}, options)
        const other = store.read({}, options)
        await vi.waitFor(() => expect(lists).toHaveLength(1))
        const deletion = store.remove({ id: '2' }, { repositoryOptions: { retry: 0 } })
        let reload: ReturnType<typeof list.execute> | undefined
        watch(deletion.isError, () => {
            reload = list.execute(true)
        }, { flush: 'sync' })
        await deletion
        const joined = store.read({}, options)
        await vi.waitFor(() => expect(lists).toHaveLength(2))
        lists[1]()
        expect((await reload)?.data).toEqual([{ id: '1' }])
        expect((await joined).data).toEqual([{ id: '1' }])
        lists[0]()
        expect((await other).data).toHaveLength(2)
        expect(list.data.value).toEqual([{ id: '1' }])
        expect(other.data.value).toEqual([{ id: '1' }])
        expect(lists).toHaveLength(2)
    })

    it('does not join a request sent before a write whose adapter throws', async () => {
        const { repository, respond } = manualRepository<Entity>()
        repository.remove = () => {
            throw new Error('Failed after sending')
        }
        const { read, remove } = defineStoreRepository<Entity>(repository, 'read-after-thrown-write')()
        const list = read({}, { keepAlive: true })
        expect((await remove({ id: '2' })).isError).toBe(true)
        void list.execute(true)
        expect(respond).toHaveLength(2)
    })
})
