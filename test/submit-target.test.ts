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

    it.each([
        { params: {}, expected: '17' },
        { params: { id: 'override' }, expected: 'override' },
        { params: { id: 0 }, expected: 0 },
    ])('routes the update to $expected before considering a default ID', async ({ params, expected }) => {
        const { repository, respond } = manualRepository<Row>()
        const update = vi.spyOn(repository, 'update')
        const store = defineStoreRepository<Row>(repository, `precedence-${expected}`, {
            defaultParameters: { id: 'fallback', team: 'A' },
        })()
        const request = store.submit(saved, params)
        expect(update.mock.calls[0][1]).toEqual({ team: 'A', id: expected })
        respond[0]({ ok: true, data: [saved] })
        expect((await request).query?.params.id).toBe(expected)
    })

    it('prefers a recovered custom key over the store default while retaining defaults for creates', async () => {
        type User = { uid?: number, name: string }
        const { repository, respond } = manualRepository<User>()
        const create = vi.spyOn(repository, 'create')
        const update = vi.spyOn(repository, 'update')
        const store = defineStoreRepository<User>(repository, 'default-uid', { keyProperty: 'uid', defaultParameters: { uid: 99 } })()
        const draft = ref<User>({ name: 'first' })
        const source = draft.value
        const handle = store.submit(draft, {}, { immediate: false })
        const first = handle.execute()
        expect(create.mock.calls[0][1]?.uid).toBe(99)
        draft.value = { name: 'other' }
        respond[0]({ ok: true, data: [{ uid: 0, name: 'first' }] })
        await first
        draft.value = source
        const second = handle.execute()
        expect(update.mock.calls[0][1]?.uid).toBe(0)
        respond[1]({ ok: true, data: [{ uid: 0, name: 'first' }] })
        await second
        handle.cleanup()
    })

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

    it.each([
        { kind: 'bytes', value: new Uint8Array([0, 1, 0]).subarray(1, 2), changed: new Uint8Array([2]) },
        { kind: 'view', value: new DataView(new Uint8Array([1]).buffer), changed: new DataView(new Uint8Array([2]).buffer) },
        { kind: 'buffer', value: new Uint8Array([1]).buffer, changed: new Uint8Array([2]).buffer },
        { kind: 'regexp', value: /user/i, changed: /user/g },
        { kind: 'map', value: new Map([['team', { id: 1 }]]), changed: new Map([['team', { id: 2 }]]) },
        { kind: 'set', value: new Set([{ id: 1 }]), changed: new Set([{ id: 2 }]) },
    ])('accepts a copied $kind destination but not a changed one', async ({ kind, value, changed }) => {
        const { store, respond, update } = fixture(`target-${kind}`)
        const draft = ref<Row>({ value: 'initial' })
        const target = { scope: value }
        const handle = store.submit(draft, target, { keepAlive: true })
        respond[0]({ ok: true, data: [saved] })
        await handle
        expect(draft.value.id).toBe('17')
        const retry = handle.execute()
        expect(update).toHaveBeenCalledOnce()
        respond[1]({ ok: true, data: [saved] })
        expect((await retry).isSuccess).toBe(true)
        const blocked = handle.execute(undefined, { scope: changed })
        expect(respond).toHaveLength(2)
        expect((await blocked).isError).toBe(true)
    })

    it('compares cyclic collections in repository options without losing destination isolation', async () => {
        const { store, respond, update } = fixture('cyclic-map')
        const draft = ref<Row>({ value: 'initial' })
        const scope = new Map<string, unknown>()
        scope.set('self', scope)
        scope.set('teams', new Set([1, 2]))
        const handle = store.submit(draft, {}, { keepAlive: true, repositoryOptions: { scope } })
        respond[0]({ ok: true, data: [saved] })
        await handle
        expect(draft.value.id).toBe('17')
        scope.set('teams', new Set([1, 3]))
        const blocked = handle.execute()
        expect(update).not.toHaveBeenCalled()
        expect((await blocked).isError).toBe(true)
    })

    it('does not equate a two-node cycle with a self reference', async () => {
        const { store, respond, update } = fixture('collapsed-cycle')
        const draft = ref<Row>({ value: 'initial' })
        const a = new Map<string, unknown>()
        const b = new Map<string, unknown>()
        a.set('next', b)
        b.set('next', a)
        const handle = store.submit(draft, {}, { keepAlive: true, repositoryOptions: { scope: a } })
        respond[0]({ ok: true, data: [saved] })
        await handle
        expect(draft.value.id).toBe('17')
        a.set('next', a)
        const blocked = handle.execute()
        expect(update).not.toHaveBeenCalled()
        expect((await blocked).isError).toBe(true)
    })

    it.each(['bytes', 'map', 'set'])('rejects a changed %s destination mutated in place', async (kind) => {
        const { store, respond, update } = fixture(`mutated-${kind}`)
        const draft = ref<Row>({ value: 'initial' })
        const bytes = new Uint8Array([0, 1, 0])
        const map = new Map([['a', 1], ['b', 2]])
        const set = new Set([1, 2])
        const handle = store.submit(draft, { bytes, map, set }, { keepAlive: true })
        respond[0]({ ok: true, data: [saved] })
        await handle
        expect(draft.value.id).toBe('17')
        if (kind === 'bytes') {
            bytes[1] = 2
        }
        else if (kind === 'map') {
            map.delete('a')
            map.set('a', 1)
        }
        else {
            set.delete(1)
            set.add(1)
        }
        const blocked = handle.execute()
        expect(update).not.toHaveBeenCalled()
        expect((await blocked).isError).toBe(true)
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
