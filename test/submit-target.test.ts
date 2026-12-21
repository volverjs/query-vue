import { flushPromises } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { defineStoreRepository } from '../src/index'
import { manualRepository, setupStoreTest } from './utils'

type Row = { id?: string, value: string }
const saved = { id: '17', value: 'initial' }

function fixture(name: string) {
    const manual = manualRepository<Row>()
    const create = vi.spyOn(manual.repository, 'create')
    const update = vi.spyOn(manual.repository, 'update')
    const store = defineStoreRepository<Row>(manual.repository, name, { cleanUpEvery: false, defaultParameters: { team: 'B' } })()
    return { ...manual, store, create, update }
}

describe('submit destination', () => {
    setupStoreTest()

    it.each(['early', 'late', 'settled'])('never sends the ID returned by A to B (response: %s)', async (timing) => {
        const { store, create, update, respond } = fixture(`cross-team-${timing}`)
        const draft = ref<Row>({ value: 'initial' })
        const skipped = vi.fn()
        const handle = store.submit(draft, {}, { immediate: false, autoExecute: true, onAutosaveSkipped: skipped })
        const first = handle.execute(undefined, { team: 'A' })
        if (timing !== 'settled') {
            draft.value.value = 'edited'
        }
        if (timing === 'late') {
            await flushPromises()
        }
        respond[0]({ ok: true, data: [saved] })
        expect((await first).item).toEqual(saved)
        if (timing === 'settled') {
            draft.value.value = 'edited'
        }
        await flushPromises()
        expect(create).toHaveBeenCalledTimes(1)
        expect(update).not.toHaveBeenCalled()
        expect(draft.value).toEqual({ value: 'edited' })
        expect(skipped).toHaveBeenCalledWith('target-mismatch', { value: 'edited' }, { team: 'B' })
        handle.stop()
    })

    it('does not recover a hidden draft ID through a new action at another destination', async () => {
        const { store, create, update, respond } = fixture('hidden-draft')
        const draft = ref<Row>({ value: 'initial' })
        const original = draft.value
        const first = store.submit(draft, { team: 'A' })
        draft.value = { value: 'different' }
        respond[0]({ ok: true, data: [saved] })
        await first
        draft.value = original
        const second = store.submit(draft, { team: 'B' })
        expect(update).not.toHaveBeenCalled()
        expect(create).toHaveBeenCalledTimes(1)
        expect((await second).isError).toBe(true)
        expect(draft.value.id).toBeUndefined()
    })

    it.each(['visible', 'hidden'])('rejects a manual retry of a %s generated ID at a different target', async (mode) => {
        const { store, create, update, respond } = fixture(`retry-${mode}`)
        const draft = ref<Row>({ value: 'initial' })
        const handle = store.submit(draft, { team: mode === 'visible' ? 'A' : 'B' }, { immediate: false })
        const first = handle.execute(undefined, { team: 'A' })
        respond[0]({ ok: true, data: [saved] })
        expect((await first).isSuccess).toBe(true)
        expect(draft.value.id).toBe(mode === 'visible' ? '17' : undefined)
        const blocked = handle.execute(undefined, { team: 'B' })
        expect(respond).toHaveLength(1)
        expect((await blocked).error?.message).toContain('destination')
        const retry = handle.execute(undefined, { team: 'A' })
        expect(create).toHaveBeenCalledTimes(1)
        expect(update.mock.calls[0][1]).toEqual({ team: 'A', id: '17' })
        respond[1]({ ok: true, data: [saved] })
        expect((await retry).isSuccess).toBe(true)
        handle.cleanup()
    })

    it('does not suppress an autosave to B with a caller-provided ID during a write to A', async () => {
        const { store, update, respond } = fixture('explicit-id')
        const draft = ref({ ...saved })
        const skipped = vi.fn()
        const handle = store.submit(draft, { team: 'B' }, { immediate: false, autoExecute: true, onAutosaveSkipped: skipped })
        const first = handle.execute(undefined, { team: 'A' })
        draft.value.value = 'edit for B'
        respond[0]({ ok: true, data: [saved] })
        await first
        await flushPromises()
        expect(skipped).not.toHaveBeenCalled()
        expect(update.mock.calls[1][1]).toEqual({ team: 'B', id: '17' })
        respond[1]({ ok: true, data: [draft.value] })
        handle.stop()
    })

    it('does not transfer a generated ID when the bound destination itself changes', async () => {
        const { store, respond, update } = fixture('bound-target')
        const draft = ref<Row>({ value: 'initial' })
        const target = ref({ team: 'A' })
        const skipped = vi.fn()
        const handle = store.submit(draft, target, { keepAlive: true, autoExecute: true, onAutosaveSkipped: skipped })
        respond[0]({ ok: true, data: [saved] })
        await handle
        expect(draft.value.id).toBe('17')
        target.value.team = 'B'
        await flushPromises()
        expect(update).not.toHaveBeenCalled()
        expect(skipped).toHaveBeenCalledOnce()
        handle.stop()
    })

    it.each([true, false])('compares effective parameters and per-request options (same destination: %s)', async (same) => {
        const { store, create, update, respond } = fixture(`options-${same}`)
        const draft = ref<Row>({ value: 'initial' })
        const skipped = vi.fn()
        const handle = store.submit(draft, {}, {
            autoExecute: true,
            immediate: false,
            repositoryOptions: { headers: { tenant: 'one' } },
            onAutosaveSkipped: skipped,
        })
        const first = handle.execute(undefined, { team: 'B' }, { headers: { tenant: same ? 'one' : 'two' } })
        draft.value.value = 'edited'
        respond[0]({ ok: true, data: [saved] })
        await first
        await flushPromises()
        expect(create).toHaveBeenCalledTimes(1)
        expect(update).toHaveBeenCalledTimes(same ? 1 : 0)
        expect(skipped).toHaveBeenCalledTimes(same ? 0 : 1)
        if (same) {
            expect(update.mock.calls[0][1]).toEqual({ id: '17', team: 'B' })
            respond[1]({ ok: true, data: [{ ...saved, value: 'edited' }] })
        }
        handle.stop()
    })

    it.each([true, false])('compares native headers by value (unchanged: %s)', async (same) => {
        const { store, respond, update } = fixture(`native-headers-${same}`)
        const draft = ref<Row>({ value: 'initial' })
        const headers = new Headers({ tenant: 'one' })
        const handle = store.submit(draft, {}, { autoExecute: true, keepAlive: true, repositoryOptions: { headers } })
        if (!same) {
            headers.set('tenant', 'two')
        }
        draft.value.value = 'queued'
        respond[0]({ ok: true, data: [saved] })
        await handle
        await flushPromises()
        expect(update).toHaveBeenCalledTimes(same ? 1 : 0)
        if (same) {
            respond[1]({ ok: true, data: [saved] })
        }
        handle.stop()
    })

    it('reports an unsent edit for a getter without guessing a writable ID field', async () => {
        const { repository, respond } = manualRepository<Row>()
        const store = defineStoreRepository<Row>(repository, 'unsent-getter', { keyProperty: row => row.id ?? '' })()
        const draft = ref<Row>({ value: 'initial' })
        const skipped = vi.fn()
        const save = store.submit(draft, {}, { autoExecute: true, keepAlive: true, onAutosaveSkipped: skipped })
        draft.value.value = 'unsent'
        respond[0]({ ok: true, data: [saved] })
        expect((await save).item).toEqual(saved)
        await flushPromises()
        expect(respond).toHaveLength(1)
        expect(draft.value).toEqual({ value: 'unsent' })
        expect(skipped).toHaveBeenCalledWith('missing-key', { value: 'unsent' }, {})
        expect(save.isSuccess.value).toBe(true)
        save.stop()
    })
})
