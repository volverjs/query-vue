import { describe, expect, it } from 'vitest'
import { ref, watch } from 'vue'
import { defineStoreRepository } from '../src/index'
import { manualRepository, setupStoreTest } from './utils'

type Row = { id: string, value: string }
const old = { id: '1', value: 'old' }
const saved = { id: '1', value: 'saved' }
const other = { id: '2', value: 'other' }
const live = { keepAlive: true, persistence: 0 }

function fixture(name: string) {
    const manual = manualRepository<Row>()
    const store = defineStoreRepository<Row>(manual.repository, name, { cleanUpEvery: false })()
    return { ...manual, store }
}

describe('result publication', () => {
    setupStoreTest()

    it.each(['remove', 'submit'])('does not publish an interrupted page over a swept %s', async (action) => {
        const { store, respond, fail } = fixture(`interrupted-${action}`)
        const slow = store.read({ page: 1 }, live)
        const mutation = action === 'remove' ? store.remove({ id: '1' }) : store.submit(saved)
        respond[1]({ ok: true, data: action === 'remove' ? [] : [saved] })
        await mutation
        store.cleanUp()
        const load = () => store.read({ page: 2 }, live)
        const page = load()
        let retry: typeof page | undefined
        const stop = watch(store.getItemByKey('1'), () => {
            stop()
            retry = load()
        }, { flush: 'sync' })
        respond[2]({ ok: true, data: [{ id: '1', value: 'partial' }, other] })
        expect((await page).data).toHaveLength(2)
        fail[3](new Error('Retry failed'))
        expect((await retry)?.isError).toBe(true)
        expect(store.items.size).toBe(0)
        respond[0]({ ok: true, data: [old] })
        expect((await slow).item).toEqual(old)
        store.cleanUp()
        expect(slow.data.value).toEqual(action === 'remove' ? [] : [saved])
    })

    it.each(['read', 'directory', 'submit'])('detaches nested %s results from the cache and other callers', async (action) => {
        type Entity = { id: string, labels: string[] }
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `copies-${action}`)()
        const params = { filter: ['a'] }
        const row = { id: '1', labels: ['first'] }
        const read = () => store.read(params, { directory: action === 'directory', keepAlive: true })
        const first = action === 'submit' ? store.submit(row, params) : read()
        const joined = action === 'submit' ? undefined : read()
        respond[0]({ ok: true, data: [row], metadata: { page: { count: 1 } } })
        const result = await first
        result.item!.labels.push('second')
        result.metadata!.page.count++
        result.query!.params.filter.push('b')
        expect(result.data[0]).toBe(result.item)
        expect(result.query?.data[0]).toBe(result.item)
        expect(first.item.value?.labels).toEqual(['first'])
        expect(first.metadata.value?.page.count).toBe(1)
        expect(params.filter).toEqual(['a'])
        if (joined) {
            expect((await joined).item?.labels).toEqual(['first'])
            const cached = await read()
            expect(respond).toHaveLength(1)
            cached.item!.labels.push('cached edit')
            expect(first.item.value?.labels).toEqual(['first'])
        }
    })

    it.each([true, false])('does not inherit another group after a reset (initial group: %s)', async (group) => {
        const { store, respond, fail } = fixture(`reset-group-${group}`)
        const options = { ...live, name: 'q', group: true }
        const first = store.read({ page: 1 }, { ...options, group })
        first.reset()
        const second = store.read({ page: 2 }, options)
        respond[1]({ ok: true, data: [other], metadata: { successor: true } })
        await second
        const replacement = store.read({ page: 1 }, options)
        fail[0](new Error('First request failed'))
        const result = await first
        expect(result.isError).toBe(true)
        expect(result.isSuccess).toBe(false)
        expect(result.data).toEqual([])
        expect(result.metadata?.successor).toBeUndefined()
        expect(result.query?.storeHashes.size).toBe(1)
        respond[2]({ ok: true, data: [saved] })
        expect((await replacement).data).toEqual([other, saved])
    })

    it('never aggregates later pages into an ungrouped caller', async () => {
        const { store, respond } = fixture('ungrouped')
        const first = store.read({ page: 1 }, { name: 'q' })
        const second = store.read({ page: 2 }, { name: 'q', group: true })
        respond[1]({ ok: true, data: [other] })
        await second
        respond[0]({ ok: true, data: [old] })
        expect((await first).data).toEqual([old])
        expect(second.data.value).toEqual([old, other])
    })

    it('deletes only the selection sent to the repository', async () => {
        const { store, respond } = fixture('selection')
        const page = store.read({}, live)
        respond[0]({ ok: true, data: [old, other] })
        await page
        const selection = ref(['1'])
        const deletion = store.remove({ id: selection.value })
        selection.value.splice(0, 1, '2')
        respond[1]({ ok: true })
        expect((await deletion).query?.params.id).toEqual(['1'])
        expect(page.data.value).toEqual([other])
    })

    it('applies an update over the nested read it started, which ended first', async () => {
        const { store, repository, respond } = fixture('nested-send')
        const update = repository.update
        let nested: ReturnType<typeof store.read> | undefined
        repository.update = (...args) => {
            const request = update(...args)
            nested = store.read({}, live)
            return request
        }
        const save = store.submit(old)
        respond[1]({ ok: true, data: [saved] })
        await nested
        respond[0]({ ok: true, data: [old] })
        expect((await save).item).toEqual(old)
        expect(nested?.item.value).toEqual(old)
    })

    it('preserves cycles and shared values inside one isolated response graph', async () => {
        type Entity = Row & { self?: Entity, labels: Map<string, Set<string>>, clone: () => never }
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'cyclic-response')()
        const row: Entity = {
            ...old,
            labels: new Map([['tags', new Set(['first'])]]),
            clone() {
                throw new Error('Unsupported clone')
            },
        }
        row.self = row
        const first = store.read({}, live)
        respond[0]({ ok: true, data: [row], metadata: { row } })
        const result = await first
        expect(result.item?.self).toBe(result.item)
        expect(result.metadata?.row).toBe(result.item)
        result.item?.labels.get('tags')?.add('second')
        expect(first.item.value?.labels.get('tags')?.size).toBe(1)
    })

    it('does not reuse metadata from a previous successful mutation', async () => {
        const { store, respond } = fixture('mutation-metadata')
        const first = store.submit(old)
        respond[0]({ ok: true, data: [old], metadata: { request: 1 } })
        await first
        const second = store.submit(saved)
        respond[1]({ ok: true, data: [saved] })
        expect((await second).metadata?.request).toBeUndefined()
        expect(second.metadata.value?.request).toBeUndefined()
    })
})
