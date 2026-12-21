import type { StoreRepositoryHash } from '../src/types'
import { describe, expect, it } from 'vitest'
import { computed, ref, watch } from 'vue'
import { defineStoreRepository } from '../src/index'
import { createItemOrder } from '../src/settlement'
import { manualRepository, setupStoreTest } from './utils'

type Row = { id: string, value: string }
const saved = { id: '17', value: 'saved' }
const live = { keepAlive: true, persistence: 0 }

function fixture(name: string) {
    const manual = manualRepository<Row>()
    const store = defineStoreRepository<Row>(manual.repository, name, { cleanUpEvery: false })()
    return { ...manual, store }
}

function detached() {
    const buffer = new ArrayBuffer(4)
    structuredClone(buffer, { transfer: [buffer] })
    return buffer
}

describe('isolated response delivery', () => {
    setupStoreTest()

    it.each(['buffer', 'getter'])('settles both readers and the cache despite a broken %s', async (mode) => {
        const { store, respond } = fixture(`copy-read-${mode}`)
        const first = store.read({})
        const joined = store.read({})
        const row = { ...saved }
        if (mode === 'getter') {
            Object.defineProperty(row, 'price', {
                enumerable: true,
                get() {
                    throw new Error('Unavailable')
                },
            })
        }
        respond[0]({ ok: true, data: [row], metadata: { total: 1, bytes: mode === 'buffer' ? detached() : null } })
        for (const result of await Promise.all([first, joined])) {
            expect(result.isSuccess).toBe(true)
            expect(result.item?.id).toBe('17')
            expect(result.metadata?.total).toBe(1)
        }
        expect(first.isLoading.value).toBe(false)
        expect(joined.isSuccess.value).toBe(true)
        expect((await store.read({})).item?.id).toBe('17')
        expect(respond).toHaveLength(1)
        const refresh = first.execute(true)
        expect(respond).toHaveLength(2)
        respond[1]({ ok: true, data: [saved] })
        expect((await refresh).isSuccess).toBe(true)
    })

    it('keeps the original response for every reader, including one joining from an item watcher', async () => {
        const { store, respond } = fixture('watcher-receipt')
        const first = store.read({}, { keepAlive: true })
        const joined = store.read({})
        let late: typeof first | undefined
        const stop = watch(store.getItemByKey('17'), (row) => {
            if (row) {
                stop()
                row.value = 'local'
                late = store.read({})
            }
        }, { flush: 'sync' })
        const row = { ...saved }
        respond[0]({ ok: true, data: [row], metadata: { row } })
        const owner = await first
        expect(late).toBeDefined()
        const readers = [owner, await joined, await late!]
        for (const result of readers) {
            expect(result.aborted).toBe(false)
            expect(result.item).toEqual(saved)
            expect(result.item).toBe(result.metadata?.row)
            result.item!.value = 'edited snapshot'
        }
        expect(first.item.value?.value).toBe('local')
        expect(respond).toHaveLength(1)
    })

    it('does not lose an acknowledged create or its draft ID when metadata cannot be copied', async () => {
        const { store, respond } = fixture('copy-create')
        const draft = ref({ id: '', value: 'draft' })
        const save = store.submit(draft)
        respond[0]({ ok: true, data: [saved], metadata: { total: 1, bytes: detached() } })
        const result = await save
        expect(result.isSuccess).toBe(true)
        expect(result.item).toEqual(saved)
        expect(result.metadata?.total).toBe(1)
        expect(save.isLoading.value).toBe(false)
        expect(store.items.get('17')).toEqual(saved)
        expect(draft.value).toEqual(saved)
    })

    it('keeps the successful response if a form setter rejects the model', async () => {
        const { store, respond } = fixture('reject-model')
        const draft = computed({
            get: () => saved,
            set() {
                throw new Error('Read only')
            },
        })
        const save = store.submit(draft)
        respond[0]({ ok: true, data: [saved] })
        expect((await save).isSuccess).toBe(true)
        expect(save.isSuccess.value).toBe(true)
    })

    it.each(['read', 'submit', 'remove'] as const)('preserves URL parameters for %s and isolates returned values', async (action) => {
        const { store, respond } = fixture(`url-${action}`)
        const target = new URL('https://example.test/one')
        const request = action === 'submit'
            ? store.submit(saved, { target })
            : store[action]({ target, id: '17' })
        target.pathname = '/changed'
        if (respond.length) {
            respond[0]({ ok: true, data: [saved] })
        }
        const result = await request
        expect(result.isSuccess).toBe(true)
        expect(result.query?.params.target.pathname).toBe('/one')
        expect(result.query?.params.target).not.toBe(target)
        expect(respond).toHaveLength(1)
    })

    it('keeps native values usable and isolates nested values returned by a shallow clone', async () => {
        const { store, respond } = fixture('native-values')
        const row = {
            ...saved,
            nested: { value: 'before' },
            clone() { return { ...this } },
        }
        const request = store.read({})
        const headers = new Headers({ test: 'yes' })
        const file = new Blob(['content'])
        const url = new URL('https://example.test/')
        respond[0]({ ok: true, data: [row], metadata: { headers, file, url, reason: new Error('reason') } })
        const result = await request
        const item = result.item as typeof row
        item.nested.value = 'changed'
        expect(row.nested.value).toBe('before')
        expect(result.metadata?.url.href).toBe(url.href)
        expect(result.metadata?.headers.get('test')).toBe('yes')
        result.metadata?.headers.set('test', 'changed')
        expect(headers.get('test')).toBe('yes')
        expect(await result.metadata?.file.text()).toBe('content')
        expect(result.metadata?.reason.message).toBe('reason')
    })

    it.each([false, true])('returns a consistent cache hit inside a page write (interrupted: %s)', async (interrupt) => {
        const { store, respond, fail } = fixture(`cache-hit-${interrupt}`)
        const rows = (value: string) => [{ id: '1', value }, { id: '2', value }]
        const first = store.read({ page: 1 }, live)
        respond[0]({ ok: true, data: rows('old') })
        await first
        const other = store.read({ page: 2 }, live)
        respond[1]({ ok: true, data: rows('old') })
        await other
        const refresh = first.execute(true)
        let cached: typeof other | undefined
        let retry: typeof first | undefined
        const stop = watch(store.getItemByKey('1'), () => {
            stop()
            cached = store.read({ page: 2 })
            if (interrupt) {
                retry = store.read({ page: 1 }, live)
            }
        }, { flush: 'sync' })
        respond[2]({ ok: true, data: rows('fresh') })
        await refresh
        if (retry) {
            fail[3](new Error('Retry failed'))
            await retry
        }
        expect((await cached)?.data).toEqual(rows('old'))
        expect(other.data.value).toEqual(rows(interrupt ? 'old' : 'fresh'))
    })

    it('retains only ordering information for pending deletes, not response bodies', () => {
        const order = createItemOrder<Row>()
        const deletion = {} as StoreRepositoryHash
        const reload = {} as StoreRepositoryHash
        order.begin(deletion, ['17', '18'])
        order.begin(reload)
        order.claim(reload, '17', saved)
        order.claim(reload, '19', { id: '19', value: 'unrelated' })
        order.finish(reload)
        expect(order.has('17')).toBe(false)
        expect(order.has('19')).toBe(false)
        expect(order.claim(deletion, '17', undefined)).toBe(false)
        expect(order.claim(deletion, '18', undefined)).toBe(true)
        order.finish(deletion)
    })

    it.each([true, false])('detaches writable sealed fields (enumerable: %s)', async (enumerable) => {
        class SealedRow {
            id = '17'
            tags: string[]

            constructor(tags: string[]) {
                this.tags = tags
                Object.defineProperty(this, 'tags', { enumerable })
                Object.seal(this)
            }

            clone(): SealedRow {
                return new SealedRow(this.tags)
            }
        }
        const { repository, respond } = manualRepository<SealedRow>()
        const store = defineStoreRepository<SealedRow>(repository, `sealed-${enumerable}`)()
        const first = store.read({}, live)
        respond[0]({ ok: true, data: [new SealedRow(['server'])] })
        const { item } = await first
        item!.tags.push('local')
        expect(Object.isSealed(item)).toBe(true)
        expect(Object.getOwnPropertyDescriptor(item, 'tags')).toMatchObject({ enumerable, configurable: false, writable: true })
        expect(first.item.value?.tags).toEqual(['server'])
    })

    it('keeps a copied configurable accessor writable', async () => {
        class RecordWithAccessor {
            id = '17'
            value = 'original'

            clone(): RecordWithAccessor {
                return Object.defineProperty(new RecordWithAccessor(), 'value', {
                    enumerable: true,
                    configurable: true,
                    get: () => this.value,
                })
            }
        }
        const { store, respond } = fixture('clone-accessor')
        const first = store.read({}, live)
        respond[0]({ ok: true, data: [new RecordWithAccessor()] })
        const { item } = await first
        item!.value = 'local'
        expect(first.item.value?.value).toBe('original')
    })

    it('preserves a custom class with private state instead of constructing a broken instance', async () => {
        class Price {
            #amount = 17

            get amount() {
                return this.#amount
            }
        }
        const { store, respond } = fixture('opaque')
        const first = store.read({})
        respond[0]({ ok: true, data: [saved], metadata: { price: new Price() } })
        expect((await first).metadata?.price.amount).toBe(17)
    })

    it('keeps the first name subscribed when its adapter starts a second submit', async () => {
        const { store, repository, respond } = fixture('reentrant-submit')
        const send = repository.update
        let second: ReturnType<typeof store.submit> | undefined
        repository.update = (...args) => {
            repository.update = send
            const result = send(...args)
            second = store.submit(saved, {}, { name: 'second', keepAlive: true })
            return result
        }
        const initial = { ...saved, value: 'initial' }
        const first = store.submit(initial, {}, { name: 'first', keepAlive: true })
        respond[1]({ ok: true, data: [saved] })
        await second
        respond[0]({ ok: true, data: [initial] })
        expect((await first).item).toEqual(initial)
        expect(first.item.value).toEqual(saved)
        expect(second?.item.value).toEqual(saved)
    })
})
