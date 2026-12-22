import { describe, expect, it } from 'vitest'
import { watch } from 'vue'
import { defineStoreRepository } from '../src/index'
import { manualRepository, setupStoreTest } from './utils'

type Row = { id: string, value: string }
const old = { id: '1', value: 'old' }
const fresh = { id: '1', value: 'fresh' }
const other = { id: '2', value: 'other' }

function fixture(name: string) {
    const { repository, respond, fail } = manualRepository<Row>()
    const store = defineStoreRepository<Row>(repository, name, { cleanUpEvery: false })()
    return { store, respond, fail }
}

function permutations(ids: number[]): number[][] {
    if (!ids.length) {
        return [[]]
    }
    return ids.flatMap(id => permutations(ids.filter(otherId => otherId !== id)).map(rest => [id, ...rest]))
}

describe('normalized item order', () => {
    setupStoreTest()

    // The page stays mounted. Each later operation can fail or be swept while
    // that page is waiting. Every operation starts before the first one settles, so
    // a read yields to any confirmed write: it can have seen the row before it.
    it.each(permutations([0, 1, 2, 3]).map(order => ({ order })))(
        'orders a page, update, delete and reload settling in order $order',
        async ({ order }) => {
            for (let mask = 0; mask < 8; mask++) {
                const { store, respond, fail } = fixture(`permutation-${order.join('')}-${mask}`)
                const page = store.read({ page: 1 }, { keepAlive: true })
                const actions = [page, store.submit(fresh), store.remove({ id: '1' }), store.read({ page: 2 })]
                const succeeds = [true, !!(mask & 1), !!(mask & 2), !!(mask & 4)]
                const rows = [old, fresh, undefined, { id: '1', value: 'reloaded' }]
                let write = -1
                let read = -1
                let loaded = false
                for (const id of order) {
                    const row = rows[id]
                    if (succeeds[id]) {
                        respond[id]({ ok: true, data: row ? [row] : [] })
                        if (id === 1 || id === 2) {
                            write = Math.max(write, id)
                        }
                        else {
                            read = Math.max(read, id)
                        }
                    }
                    else {
                        fail[id](new Error('Operation failed'))
                    }
                    const result = await actions[id]
                    expect(result.isSuccess).toBe(succeeds[id])
                    expect(result.isError).toBe(!succeeds[id])
                    loaded ||= id === 0
                    store.cleanUp()
                    const expected = loaded ? rows[write === -1 ? read : write] : undefined
                    expect(page.item.value, `mask ${mask}, after ${id}`).toEqual(expected)
                    expect(store.items.get('1')).toEqual(expected)
                }
                store.$dispose()
            }
        },
    )

    it.each(['read', 'submit'])('keeps a confirmed %s newer than an outstanding page after cleanup', async (action) => {
        const { store, respond } = fixture(`swept-${action}`)
        const page = store.read({ page: 1 }, { keepAlive: true })
        const newer = action === 'read' ? store.read({ page: 2 }) : store.submit(fresh)
        respond[1]({ ok: true, data: [fresh] })
        await newer
        store.cleanUp()
        expect(store.items.size).toBe(0)
        respond[0]({ ok: true, data: [old, other] })
        expect((await page).data).toEqual([old, other])
        expect(page.data.value).toEqual([fresh, other])
        expect(store.hashes.size).toBe(1)
    })

    it.each(['sweep', 'failed retry'])('does not let an older read undo a confirmed update after a %s', async (mode) => {
        const { store, respond, fail } = fixture(`update-${mode}`)
        const page = store.read({}, { keepAlive: true })
        const save = store.submit(fresh)
        if (mode === 'sweep') {
            save.cleanup()
            store.cleanUp()
        }
        else {
            const retry = store.submit(fresh)
            fail[2](new Error('Retry failed'))
            expect((await retry).isError).toBe(true)
        }
        respond[1]({ ok: true, data: [fresh] })
        expect((await save).item).toEqual(fresh)
        expect(store.items.size).toBe(0)
        respond[0]({ ok: true, data: [old] })
        expect((await page).item).toEqual(old)
        expect(page.item.value).toEqual(fresh)
        page.reset()
        expect(store.items.size).toBe(0)
    })

    it.each(['sweep', 'failed retry'])('restores a referenced row saved after a delete despite a %s', async (mode) => {
        for (const deleteFirst of [true, false]) {
            const { store, respond, fail } = fixture(`restore-${mode}-${deleteFirst}`)
            const page = store.read({}, { keepAlive: true })
            respond[0]({ ok: true, data: [old] })
            await page
            const deletion = store.remove({ id: '1' })
            const save = store.submit([fresh, other])
            if (mode === 'sweep') {
                save.cleanup()
                store.cleanUp()
            }
            else {
                const retry = store.submit([fresh, other])
                fail[3](new Error('Retry failed'))
                expect((await retry).isError).toBe(true)
            }
            if (deleteFirst) {
                respond[1]({ ok: true })
                await deletion
                expect(page.data.value).toEqual([])
            }
            respond[2]({ ok: true, data: [fresh, other] })
            expect((await save).data).toEqual([fresh, other])
            if (!deleteFirst) {
                respond[1]({ ok: true })
                await deletion
            }
            expect(page.data.value).toEqual([fresh])
            expect(store.items.has('2')).toBe(false)
            store.cleanUp()
            expect(store.hashes.size).toBe(1)
            expect(page.item.value).toEqual(fresh)
        }
    })

    it('does not restore the rest of a bulk save after a row watcher resets the page', async () => {
        const { store, respond } = fixture('restore-unmounted-page')
        const page = store.read({}, { keepAlive: true })
        respond[0]({ ok: true, data: [old, other] })
        await page
        const deletion = store.remove({ id: ['1', '2'] })
        const save = store.submit([fresh, other])
        save.cleanup()
        store.cleanUp()
        respond[1]({ ok: true })
        await deletion
        expect(page.data.value).toEqual([])
        const stop = watch(store.getItemByKey('1'), () => {
            stop()
            page.reset()
        }, { flush: 'sync' })
        respond[2]({ ok: true, data: [fresh, other] })
        expect((await save).data).toEqual([fresh, other])
        expect(store.hashes.size).toBe(0)
        expect(store.items.size).toBe(0)
    })

    it.each([1, 2])('does not revive a deleted row when a read of page %i is interrupted', async (pageNumber) => {
        const { store, respond, fail } = fixture(`interrupted-deletion-${pageNumber}`)
        const page = store.read({ page: 1 }, { keepAlive: true })
        respond[0]({ ok: true, data: [old, other] })
        await page
        const deletion = store.remove({ id: '1' })
        respond[1]({ ok: true })
        await deletion
        expect(page.data.value).toEqual([other])
        const load = () => store.read({ page: pageNumber }, { persistence: 0, keepAlive: true })
        let next: typeof page | undefined
        const stop = watch(store.getItemByKey('1'), (row) => {
            if (row) {
                stop()
                next = load()
            }
        }, { flush: 'sync' })
        const refresh = load()
        respond[2]({ ok: true, data: [fresh, other] })
        expect((await refresh).item).toEqual(fresh)
        expect(respond).toHaveLength(4)
        fail[3](new Error('Replacement failed'))
        expect((await next)?.data).toEqual(pageNumber === 1 ? [other] : [])
        expect(page.data.value).toEqual([other])
        expect(store.items.has('1')).toBe(false)
    })

    it.each(['same list', 'other page', 'detail'])('applies a confirmed write over a read that ended first: %s', async (kind) => {
        for (const action of ['save', 'delete']) {
            const { store, respond } = fixture(`overlap-${kind}-${action}`)
            const page = store.read({ page: 1 }, { keepAlive: true })
            respond[0]({ ok: true, data: [old, other] })
            await page
            const write = action === 'save' ? store.submit(fresh) : store.remove({ id: '1' })
            // The server answers this read before it commits the write.
            const read = kind === 'same list' ? page.execute(true) : store.read(kind === 'detail' ? { id: '1' } : { page: 2 }, { keepAlive: true })
            respond[2]({ ok: true, data: [old] })
            await read
            respond[1]({ ok: true, data: action === 'save' ? [fresh] : [] })
            expect((await write).isSuccess).toBe(true)
            expect(store.getItemByKey('1').value).toEqual(action === 'save' ? fresh : undefined)
            expect(page.data.value[0]).toEqual(action === 'save' ? fresh : kind === 'same list' ? undefined : other)
        }
    })

    it.each(['save', 'delete'])('keeps a confirmed %s over a read already in flight', async (action) => {
        const { store, respond } = fixture(`in-flight-${action}`)
        const page = store.read({}, { keepAlive: true })
        respond[0]({ ok: true, data: [old] })
        await page
        const write = action === 'save' ? store.submit(fresh) : store.remove({ id: '1' })
        const reload = page.execute(true)
        respond[1]({ ok: true, data: action === 'save' ? [fresh] : [] })
        await write
        respond[2]({ ok: true, data: [old] })
        expect((await reload).data).toEqual([old])
        expect(page.data.value).toEqual(action === 'save' ? [fresh] : [])
        // A read that starts after the confirmation is trusted again.
        const next = page.execute(true)
        respond[3]({ ok: true, data: [{ id: '1', value: 'later' }] })
        await next
        expect(page.item.value?.value).toBe('later')
    })

    it('keeps the last write when an older one settles after a reload', async () => {
        const { store, respond } = fixture('writes-around-read')
        const page = store.read({}, { keepAlive: true })
        const first = store.submit({ id: '1', value: 'first' })
        const second = store.submit(fresh)
        respond[2]({ ok: true, data: [fresh] })
        await second
        const reload = store.read({ page: 2 }, { keepAlive: true })
        respond[3]({ ok: true, data: [fresh] })
        await reload
        respond[1]({ ok: true, data: [{ id: '1', value: 'first' }] })
        await first
        expect(reload.item.value).toEqual(fresh)
        respond[0]({ ok: true, data: [old] })
        await page
        expect(page.item.value).toEqual(fresh)
    })

    it('orders a delete, an overlapping reload and an old page per item', async () => {
        const { store, respond } = fixture('reload-after-delete')
        const page = store.read({ page: 1 }, { keepAlive: true })
        const deletion = store.remove({ id: ['1', '2'] })
        const reload = store.read({ page: 2 })
        respond[2]({ ok: true, data: [fresh] })
        await reload
        respond[1]({ ok: true })
        await deletion
        store.cleanUp()
        respond[0]({ ok: true, data: [old, other] })
        await page
        // The reload can have seen the row before the deletion.
        expect(page.data.value).toEqual([])
        expect(store.items.size).toBe(0)
    })
})
