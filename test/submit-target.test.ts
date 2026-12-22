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

    it('keeps nested params as they were at the edit', async () => {
        const { store, update, respond } = fixture('nested-params')
        const draft = ref<Row>({ ...saved })
        const params = ref({ scope: { team: 'A' } })
        const handle = store.submit(draft, params, { immediate: false, autoExecute: true })
        draft.value.value = 'edited'
        handle.ignoreUpdates(() => {
            params.value.scope.team = 'B'
        })
        await flushPromises()
        expect(update.mock.calls[0][1]?.scope).toEqual({ team: 'A' })
        respond[0]({ ok: true, data: [saved] })
        await flushPromises()
        handle.stop()
    })

    it('writes the ID back after a one-off request override', async () => {
        const { store, update, respond } = fixture('timeout')
        const draft = ref<Row>({ value: 'initial' })
        const handle = store.submit(draft, {}, { immediate: false })
        const first = handle.execute(undefined, undefined, { timeout: 8000 })
        respond[0]({ ok: true, data: [saved] })
        await first
        expect(draft.value).toEqual(saved)
        const next = handle.execute()
        expect(update).toHaveBeenCalledTimes(1)
        respond[1]({ ok: true, data: [saved] })
        expect((await next).isSuccess).toBe(true)
    })

    it('passes repository options to the adapter without copying them', async () => {
        const { store, create, respond } = fixture('option-identity')
        const options = { routes: new Map([[{}, 'A']]) }
        const save = store.submit({ value: 'A' }, {}, { repositoryOptions: options })
        expect(create.mock.calls[0][2]).toBe(options)
        respond[0]({ ok: true, data: [saved] })
        await save
    })

    it('evicts the requested rows even if the adapter edits its parameters', async () => {
        const { store, repository, respond } = fixture('mutating-remove')
        const page = store.read({}, { keepAlive: true })
        respond[0]({ ok: true, data: [{ id: '1', value: 'A' }, { id: '2', value: 'B' }] })
        await page
        const { remove } = repository
        repository.remove = (params, ...rest) => {
            (params!.id as string[]).splice(0, 1, '2')
            return remove(params, ...rest)
        }
        const removal = store.remove({ id: ['1'] })
        respond[1]({ ok: true, data: [] })
        expect((await removal).isSuccess).toBe(true)
        expect(page.data.value.map(row => row.id)).toEqual(['2'])
    })
})
