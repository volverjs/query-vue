import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { effectScope, h, nextTick, readonly, ref } from 'vue'
import { defineStoreRepository } from '../src/index'
import { manualRepository, setupStoreTest } from './utils'

type Row = { id: string, value: string }
const create = { id: '', value: 'A' }
const saved = { id: '17', value: 'A' }

function fixture(name: string) {
    const manual = manualRepository<Row>()
    const store = defineStoreRepository<Row>(manual.repository, name, { cleanUpEvery: false })()
    return { ...manual, store }
}

describe('draft ownership', () => {
    setupStoreTest()

    it.each(['012', '021', '102', '120', '201', '210'])('recovers the ID of A after a retry on B settles in order %s', async (order) => {
        const { store, respond, fail } = fixture(`drafts-${order}`)
        const draft = ref({ ...create })
        const original = draft.value
        const first = store.submit(draft)
        draft.value = { id: '', value: 'B' }
        const attempts = [first, store.submit(draft), store.submit(draft)]
        for (const index of order) {
            const i = Number(index)
            if (i === 0) {
                draft.value = original
                original.value = 'unsent'
            }
            if (i === 2) {
                fail[i](new Error('Retry failed'))
            }
            else {
                respond[i]({ ok: true, data: [i === 0 ? saved : { id: '42', value: 'B' }] })
            }
            expect((await attempts[i]).isSuccess).toBe(i !== 2)
        }
        expect(draft.value).toEqual({ id: '17', value: 'unsent' })
        const next = store.submit(draft)
        expect(next.query.value?.params.id).toBe('17')
        respond[3]({ ok: true, data: [saved] })
        await next
    })

    it.each([true, false])('uses the provider model setter to reconcile an edited create (readonly: %s)', async (immutable) => {
        const { store, respond } = fixture(`model-${immutable}`)
        const draft = ref({ ...create })
        const wrapper = mount(store.SubmitProvider, {
            props: { modelValue: immutable ? readonly(draft.value) : draft.value, options: { immediate: true } },
        })
        draft.value.value = 'unsent'
        respond[0]({ ok: true, data: [saved] })
        await nextTick()
        await nextTick()
        expect(wrapper.emitted('update:modelValue')).toEqual([[{ id: '17', value: 'unsent' }]])
        expect(draft.value.id).toBe('')
        wrapper.unmount()
    })

    it('does not resubmit a provider model update echoed by its parent', async () => {
        const { store, respond } = fixture('model-echo')
        const draft = ref({ ...create })
        const wrapper = mount({
            render: () => h(store.SubmitProvider, {
                'modelValue': draft.value,
                'onUpdate:modelValue': (value: Row) => {
                    draft.value = value
                },
                'options': { immediate: true, autoExecute: true },
            }),
        })
        respond[0]({ ok: true, data: [saved] })
        await nextTick()
        await nextTick()
        expect(draft.value).toEqual(saved)
        expect(respond).toHaveLength(1)
        draft.value.value = 'new edit'
        await nextTick()
        expect(respond).toHaveLength(2)
        respond[1]({ ok: true, data: [{ ...saved, value: 'new edit' }] })
        await nextTick()
        await nextTick()
        expect(respond).toHaveLength(2)
        wrapper.unmount()
    })

    it('never infers a writable field from a named getter', async () => {
        type Nested = { nested: { id: string }, value: string }
        const { repository, respond } = manualRepository<Nested>()
        const store = defineStoreRepository<Nested>(repository, 'nested-getter', {
            keyProperty: { name: 'id', get: row => row.nested.id },
        })()
        const draft = ref({ nested: { id: '' }, value: 'A' })
        const first = store.submit(draft)
        draft.value.value = 'unsent'
        respond[0]({ ok: true, data: [{ nested: { id: '17' }, value: 'A' }] })
        expect((await first).item?.nested.id).toBe('17')
        expect(draft.value).toEqual({ nested: { id: '' }, value: 'unsent' })
    })

    it('does not replace a different record when execute overrides the submitted data', async () => {
        const { store, respond } = fixture('override')
        const draft = ref({ id: '1', value: 'unsent' })
        const action = store.submit(draft, {}, { immediate: false })
        const request = action.execute(saved)
        respond[0]({ ok: true, data: [saved] })
        expect((await request).item).toEqual(saved)
        expect(draft.value).toEqual({ id: '1', value: 'unsent' })
    })

    it('does not attach a create ID after clearing the draft in place', async () => {
        const { store, respond } = fixture('clear-in-place')
        const draft = ref({ ...create })
        const first = store.submit(draft)
        Object.assign(draft.value, { id: '', value: '' })
        respond[0]({ ok: true, data: [saved] })
        await first
        expect(draft.value).toEqual({ id: '', value: '' })
    })

    it('keeps unsent edits while the submitting scope is paused', async () => {
        const { store, respond } = fixture('paused')
        const scope = effectScope()
        const draft = ref({ ...saved })
        const first = scope.run(() => store.submit(draft))!
        scope.pause()
        draft.value.value = 'unsent'
        respond[0]({ ok: true, data: [saved] })
        await first
        scope.resume()
        scope.stop()
        expect(draft.value.value).toBe('unsent')
    })

    it('keeps a successful create and syncs non-JSON values without sharing state', async () => {
        type Entity = Row & { total: bigint, created: Date }
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'structured-draft')()
        const draft = ref({ ...create, total: 0n, created: new Date(0) })
        const first = store.submit(draft)
        const row = { ...saved, total: 1n, created: new Date(1000) }
        respond[0]({ ok: true, data: [row] })
        const result = await first
        expect(result.isSuccess).toBe(true)
        expect(result.item).toEqual(row)
        expect(draft.value).toEqual(row)
        expect(draft.value.created).not.toBe(row.created)
        expect(result.item?.created).not.toBe(row.created)
    })
})
