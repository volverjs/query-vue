import { Hash } from '@volverjs/data/hash'
import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref, watch } from 'vue'
import { defineStoreRepository } from '../src/index'
import { createTestRepository } from './repository'
import { fetchMock, manualRepository, setupStoreTest } from './utils'

type Entity = { id: string }
const repositoryHttp = createTestRepository<Entity>()

describe('store', () => {
    setupStoreTest()

    it('getQueryByName returns undefined for an unknown query', () => {
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'store-unknown-query',
        )
        const { getQueryByName } = useStore()
        expect(getQueryByName('does-not-exist').value).toBeUndefined()
    })

    it('getItemsByKeys returns every cached item matching the keys', async () => {
        fetchMock.mockResponseOnce(
            JSON.stringify([{ id: '1' }, { id: '2' }, { id: '3' }]),
        )
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'store-items-by-keys',
        )
        const { read, getItemsByKeys } = useStore()
        read({})
        await flushPromises()
        const items = getItemsByKeys(['1', '3', 'missing'])
        expect(items.value.map(item => item.id)).toEqual(['1', '3'])
    })

    it('resetQuery clears the query data and evicts unreferenced items', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '12345' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'store-reset-query',
        )
        const { read, getItemByKey, getQueryByName, resetQuery } = useStore()
        read({ id: '12345' }, { name: 'my-query' })
        await flushPromises()
        expect(getItemByKey('12345').value?.id).toBe('12345')
        expect(getQueryByName('my-query').value?.data?.[0]?.id).toBe('12345')

        resetQuery('my-query')
        // the query is emptied
        expect(getQueryByName('my-query').value?.data).toEqual([])
        // and the item is evicted because no living hash references it anymore
        expect(getItemByKey('12345').value).toBeUndefined()
    })

    it.each(['read', 'submit'])('keeps normalized rows when an item watcher sweeps during %s', async (action) => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `sweep-rows-${action}`)()
        const stop = watch(store.getItemByKey('second'), (item) => {
            if (item) {
                store.cleanUp()
            }
        }, { flush: 'sync' })
        const rows = [{ id: 'first' }, { id: 'second' }, { id: 'third' }]
        const result = action === 'read'
            ? store.read({}, { keepAlive: true })
            : store.submit(rows, {}, { keepAlive: true })
        respond[0]({ ok: true, data: rows })
        const snapshot = await result
        stop()
        expect(snapshot.data).toEqual(rows)
        expect(result.data.value).toEqual(rows)
        expect(store.getItemByKey('second').value?.id).toBe('second')
    })

    it.each([
        { action: 'read', immediate: true },
        { action: 'submit', immediate: true },
        { action: 'read', immediate: false },
        { action: 'submit', immediate: false },
    ])('stops focus and visibility events on first execution cleanup: %o', async ({ action, immediate }) => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `dispose-events-${action}-${immediate}`)()
        const scope = effectScope()
        let dispose = () => scope.stop()
        const stop = watch(() => store.hashes.size, () => {
            stop()
            dispose()
        }, { flush: 'sync' })
        const options = { name: 'q', immediate, autoExecuteOnWindowFocus: true, autoExecuteOnDocumentVisibility: true }
        const first = scope.run(() => action === 'read'
            ? store.read({}, options)
            : store.submit({ id: '1' }, {}, options))!
        dispose = first.cleanup
        const execution = immediate ? first : first.execute()
        respond[0]({ ok: true, data: [{ id: '1' }] })
        await execution
        store.cleanUp()
        const visibility = vi.spyOn(document, 'visibilityState', 'get')
        try {
            window.dispatchEvent(new Event('blur'))
            visibility.mockReturnValue('hidden')
            document.dispatchEvent(new Event('visibilitychange'))
            await nextTick()
            window.dispatchEvent(new Event('focus'))
            visibility.mockReturnValue('visible')
            document.dispatchEvent(new Event('visibilitychange'))
            await nextTick()
            expect(respond).toHaveLength(1)
            expect(store.queries.has('q')).toBe(false)
        }
        finally {
            visibility.mockRestore()
            first.stop()
            scope.stop()
        }
    })

    it.each(['read', 'submit'])('drops a queued %s on stop, cleanup or scope disposal without blocking manual reuse', async (action) => {
        vi.useFakeTimers()
        try {
            for (const mode of ['stop', 'cleanup', 'scope', 'retained']) {
                const { repository, respond } = manualRepository<Entity>()
                const store = defineStoreRepository<Entity>(repository, `queued-${action}-${mode}`, { cleanUpEvery: false })()
                const scope = effectScope()
                const input = ref({ id: '1' })
                const options = { immediate: false, autoExecute: true, autoExecuteDebounce: 50, keepAlive: mode === 'retained' }
                const handle = scope.run(() => action === 'read'
                    ? store.read(input, options)
                    : store.submit(input, {}, options))!
                input.value.id = '2'
                await nextTick()
                expect(vi.getTimerCount()).toBeGreaterThan(0)
                if (mode === 'scope' || mode === 'retained') {
                    scope.stop()
                }
                else if (mode === 'cleanup') {
                    handle.cleanup()
                }
                else {
                    handle.stop()
                }
                await vi.advanceTimersByTimeAsync(60)
                expect(respond, mode).toHaveLength(0)
                const manual = handle.execute()
                expect(respond).toHaveLength(1)
                respond[0]({ ok: true, data: [{ id: '2' }] })
                expect((await manual).isSuccess).toBe(true)
                handle.cleanup()
                scope.stop()
                store.$dispose()
            }
        }
        finally {
            vi.useRealTimers()
        }
    })

    it.each(['read', 'submit'])('releasing an awaited %s suppresses its queued run but not a manual retry', async (action) => {
        vi.useFakeTimers()
        try {
            const { repository, respond } = manualRepository<Entity>()
            const store = defineStoreRepository<Entity>(repository, `release-queued-${action}`, { cleanUpEvery: false })()
            const input = ref({ id: '1' })
            const options = { name: 'q', autoExecute: true, autoExecuteDebounce: 50, disablePayloadSync: true }
            const handle = action === 'read' ? store.read(input, options) : store.submit(input, {}, options)
            input.value = { id: '2' }
            await nextTick()
            respond[0]({ ok: true, data: [{ id: '1' }] })
            await handle
            await vi.advanceTimersByTimeAsync(60)
            expect(respond).toHaveLength(1)
            expect(store.queries.get('q')?.enabled).toBe(false)
            const retry = handle.execute()
            respond[1]({ ok: true, data: [{ id: '2' }] })
            await retry
            expect(store.queries.get('q')?.enabled).toBe(true)
            handle.cleanup()
            store.cleanUp()
            expect(store.queries.has('q')).toBe(false)
        }
        finally {
            vi.useRealTimers()
        }
    })

    it.each(['read', 'submit'])('stops only the queued executeWhen callback of the selected %s', async (action) => {
        vi.useFakeTimers()
        const scope = effectScope()
        try {
            const { repository, respond } = manualRepository<Entity>()
            const store = defineStoreRepository<Entity>(repository, `gate-${action}`, { cleanUpEvery: false })()
            const gate = ref(false)
            const options = { executeWhen: gate, autoExecuteDebounce: 50 }
            const start = (id: string) => action === 'read' ? store.read({ id }, options) : store.submit({ id }, {}, options)
            const [first, second] = scope.run(() => [start('1'), start('2')])!
            gate.value = true
            await nextTick()
            first.stop()
            await vi.advanceTimersByTimeAsync(60)
            expect(respond).toHaveLength(1)
            expect(first.isLoading.value).toBe(false)
            expect(second.isLoading.value).toBe(true)
            second.stop()
            respond[0]({ ok: true, data: [{ id: '2' }] })
            await nextTick()
            await nextTick()
            expect(second.isSuccess.value).toBe(true)
        }
        finally {
            scope.stop()
            vi.useRealTimers()
        }
    })

    it('cleanUp removes disabled queries, their hashes and orphan items', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '12345' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'store-cleanup',
        )
        const { read, getItemByKey, hashes, queries, cleanUp } = useStore()
        const handle = read({ id: '12345' }, { name: 'to-clean' })
        await flushPromises()
        expect(getItemByKey('12345').value?.id).toBe('12345')
        // `queries`/`hashes` are pinia state, already unwrapped to the Map
        expect(queries.has('to-clean')).toBe(true)

        // disable the query, then run the clean up
        handle.cleanup()
        cleanUp()

        expect(queries.has('to-clean')).toBe(false)
        expect(hashes.size).toBe(0)
        expect(getItemByKey('12345').value).toBeUndefined()
    })

    it('uses a custom keyProperty function to index items', async () => {
        type UuidEntity = { uuid: string }
        fetchMock.mockResponseOnce(JSON.stringify([{ uuid: 'abc' }]))
        const repo = createTestRepository<UuidEntity>(':uuid?')
        const useStore = defineStoreRepository<UuidEntity>(
            repo,
            'store-keyproperty-fn',
            { keyProperty: entity => entity.uuid },
        )
        const { read, getItemByKey } = useStore()
        read({ uuid: 'abc' })
        await flushPromises()
        expect(getItemByKey('abc').value?.uuid).toBe('abc')
    })

    it('uses a custom keyProperty object { name, get }', async () => {
        type UuidEntity = { uuid: string }
        fetchMock.mockResponseOnce(JSON.stringify([{ uuid: 'xyz' }]))
        const repo = createTestRepository<UuidEntity>(':uuid?')
        const useStore = defineStoreRepository<UuidEntity>(
            repo,
            'store-keyproperty-object',
            { keyProperty: { name: 'uuid', get: entity => entity.uuid } },
        )
        const { read, getItemByKey } = useStore()
        read({ uuid: 'xyz' })
        await flushPromises()
        expect(getItemByKey('xyz').value?.uuid).toBe('xyz')
    })

    it('merges defaultParameters into every request', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'store-default-parameters',
            { defaultParameters: { lang: 'en' } },
        )
        const { read } = useStore()
        read({ id: '1' })
        await flushPromises()
        const request = fetchMock.mock.calls[0][0] as Request
        expect(request.url).toContain('lang=en')
    })

    it('uses the provided hashFunction', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }]))
        const hashFunction = vi.fn((str: string) => Hash.cyrb53(str))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'store-hash-function',
            { hashFunction },
        )
        const { read } = useStore()
        read({ id: '1' })
        await flushPromises()
        expect(hashFunction).toHaveBeenCalled()
    })

    it('accepts cleanUpEvery: false (auto clean up disabled)', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ id: '1' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'store-cleanup-disabled',
            { cleanUpEvery: false },
        )
        const { read, getItemByKey } = useStore()
        const { isSuccess } = read({ id: '1' })
        await flushPromises()
        expect(isSuccess.value).toBe(true)
        expect(getItemByKey('1').value?.id).toBe('1')
    })
})
