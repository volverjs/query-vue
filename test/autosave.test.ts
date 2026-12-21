import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, h, nextTick, ref } from 'vue'
import { defineStoreRepository } from '../src/index'
import { manualRepository, setupStoreTest } from './utils'

type Row = { id?: string, value: string, quantity?: number }
const saved = { id: '17', value: 'A' }

function fixture(name: string) {
    const manual = manualRepository<Row>()
    const create = vi.spyOn(manual.repository, 'create')
    const update = vi.spyOn(manual.repository, 'update')
    const store = defineStoreRepository<Row>(manual.repository, name, { cleanUpEvery: false })()
    return { ...manual, store, create, update }
}

describe('autosave', () => {
    setupStoreTest()

    it.each(['composable', 'provider'])('uses the ID confirmed before the queued edit runs: %s', async (mode) => {
        vi.useFakeTimers()
        const { store, create, update, respond } = fixture(`queued-${mode}`)
        const draft = ref<Row>({ value: 'A' })
        const options = { immediate: true, keepAlive: true, autoExecute: true, autoExecuteDebounce: 50 }
        const handle = mode === 'composable' ? store.submit(draft, {}, options) : undefined
        const wrapper = handle
            ? undefined
            : mount({
                    render: () => h(store.SubmitProvider, {
                        'modelValue': draft.value,
                        'onUpdate:modelValue': (value: Row) => {
                            draft.value = value
                        },
                        options,
                    }),
                })
        try {
            draft.value.value = 'edited'
            await nextTick()
            respond[0]({ ok: true, data: [saved] })
            await vi.advanceTimersByTimeAsync(1)
            expect(draft.value).toEqual({ id: '17', value: 'edited' })
            await vi.advanceTimersByTimeAsync(55)
            expect(create).toHaveBeenCalledTimes(1)
            expect(update).toHaveBeenCalledTimes(1)
            expect(update.mock.calls[0][0]).toEqual(draft.value)
            expect(update.mock.calls[0][1]?.id).toBe('17')
            respond[1]({ ok: true, data: [{ ...draft.value }] })
            await vi.advanceTimersByTimeAsync(60)
            expect(respond).toHaveLength(2)
        }
        finally {
            handle?.stop()
            wrapper?.unmount()
            vi.useRealTimers()
        }
    })

    it.each(['edit', 'replace', 'clear', 'stop', 'rekey'])('reconciles only the first queued create ID after an ignored %s', async (change) => {
        const { store, create, update, respond } = fixture(`queued-first-${change}`)
        const draft = ref<Row>({ value: 'initial' })
        const handle = store.submit(draft, {}, { immediate: false, autoExecute: true })
        draft.value.value = 'queued'
        handle.ignoreUpdates(() => {
            if (change === 'replace') {
                draft.value = { value: 'replacement' }
            }
            else {
                draft.value.value = change === 'clear' ? '' : 'unsent'
            }
        })
        await flushPromises()
        expect(create.mock.calls[0][0]).toEqual({ value: 'queued' })
        if (change === 'stop') {
            handle.stop()
        }
        if (change === 'rekey') {
            handle.ignoreUpdates(() => {
                draft.value.id = '42'
            })
        }
        respond[0]({ ok: true, data: [saved] })
        await flushPromises()
        if (change === 'replace') {
            expect(draft.value).toEqual({ value: 'replacement' })
        }
        else if (change === 'clear') {
            expect(draft.value).toEqual({ value: '' })
        }
        else {
            const id = change === 'rekey' ? '42' : '17'
            expect(draft.value).toEqual({ id, value: 'unsent' })
            const next = handle.execute()
            expect(create).toHaveBeenCalledTimes(1)
            expect(update.mock.calls[0][1]?.id).toBe(id)
            respond[1]({ ok: true, data: [draft.value] })
            await next
        }
        handle.cleanup()
    })

    it.each(['dispose', 'destination', 'replace'])('skips ID-only write-back after a change during the request: %s', async (change) => {
        const { store, respond } = fixture(`queued-owner-${change}`)
        const draft = ref<Row>({ value: 'initial' })
        const params = ref({ team: 'A' })
        const scope = effectScope()
        const handle = scope.run(() => store.submit(draft, params, { immediate: false, autoExecute: true }))!
        draft.value.value = 'queued'
        handle.ignoreUpdates(() => {
            draft.value.value = 'unsent'
        })
        await flushPromises()
        expect(respond).toHaveLength(1)
        if (change === 'dispose') {
            scope.stop()
        }
        else {
            handle.ignoreUpdates(() => {
                if (change === 'destination') {
                    params.value = { team: 'B' }
                }
                else {
                    draft.value = { value: 'unsent' }
                }
            })
        }
        respond[0]({ ok: true, data: [saved] })
        await flushPromises()
        expect(draft.value).toEqual({ value: 'unsent' })
        expect(respond).toHaveLength(1)
        scope.stop()
    })

    it.each(['replace', 'in-place'])('does not retarget a queued save through ignoreUpdates: %s', async (mode) => {
        vi.useFakeTimers()
        const { store, update, respond } = fixture(`ignored-${mode}`)
        const draft = ref({ ...saved })
        const params = ref({ target: 'one' })
        const save = store.submit(draft, params, { immediate: false, autoExecute: true, autoExecuteDebounce: 50 })
        try {
            draft.value.value = 'queued'
            await nextTick()
            save.ignoreUpdates(() => {
                if (mode === 'replace') {
                    draft.value = { id: '42', value: 'ignored' }
                    params.value = { target: 'two' }
                }
                else {
                    draft.value.value = 'ignored'
                    params.value.target = 'two'
                }
            })
            expect(respond).toHaveLength(0)
            await vi.advanceTimersByTimeAsync(60)
            expect(update.mock.calls[0][0]).toEqual({ id: '17', value: 'queued' })
            expect(update.mock.calls[0][1]?.target).toBe('one')
            respond[0]({ ok: true, data: [saved] })
            await vi.advanceTimersByTimeAsync(60)
            expect(draft.value.value).toBe('ignored')
            expect(respond).toHaveLength(1)
        }
        finally {
            save.stop()
            vi.useRealTimers()
        }
    })

    it.each([false, true])('keeps the eligibility of the queued edit across an ignored switch (pending: %s)', async (pending) => {
        const { store, update, respond } = fixture(`eligible-${pending}`)
        const draft = ref({ ...saved })
        const handle = store.submit(draft, {}, {
            immediate: pending,
            autoExecute: true,
            executeWhen: item => !!item && !Array.isArray(item) && !!item.value,
        })
        draft.value.value = 'queued'
        if (pending) {
            await nextTick()
        }
        handle.ignoreUpdates(() => {
            draft.value = { id: '42', value: '' }
        })
        if (pending) {
            respond[0]({ ok: true, data: [saved] })
        }
        await flushPromises()
        const index = pending ? 1 : 0
        expect(update.mock.calls[index]?.[0]).toEqual({ id: '17', value: 'queued' })
        respond[index]({ ok: true, data: [saved] })
        await flushPromises()
        expect(draft.value).toEqual({ id: '42', value: '' })
        handle.stop()
    })

    it('cancels a queued edit when a non-ignored gate closes', async () => {
        const { store, respond } = fixture('close-gate')
        const gate = ref(true)
        const draft = ref({ ...saved })
        const handle = store.submit(draft, {}, { immediate: false, autoExecute: true, executeWhen: gate })
        draft.value.value = 'queued'
        gate.value = false
        await flushPromises()
        expect(respond).toHaveLength(0)
        handle.stop()
    })

    it.each([0, 50])('honors stop during preparation with a delay of %i', async (delay) => {
        vi.useFakeTimers()
        const { store, respond } = fixture(`reentrant-stop-${delay}`)
        const draft = ref({ ...saved })
        let stop: () => void
        class RequestOptions {
            [key: string]: unknown

            clone() {
                stop()
                return new RequestOptions()
            }
        }
        const handle = store.submit(draft, {}, {
            immediate: false,
            autoExecute: true,
            autoExecuteDebounce: delay,
            repositoryOptions: new RequestOptions(),
        })
        stop = handle.stop
        try {
            draft.value.value = 'queued'
            await vi.advanceTimersByTimeAsync(60)
            expect(respond).toHaveLength(0)
            const manual = handle.execute()
            respond[0]({ ok: true, data: [saved] })
            expect((await manual).isSuccess).toBe(true)
        }
        finally {
            vi.useRealTimers()
        }
    })

    it('only sends the latest edit if a custom clone queues a newer one', async () => {
        const { store, update, respond } = fixture('reentrant-edit')
        const draft = ref({ ...saved })
        class RequestOptions {
            [key: string]: unknown

            clone() {
                draft.value.value = 'newer'
                return new RequestOptions()
            }
        }
        const handle = store.submit(draft, {}, {
            immediate: false,
            autoExecute: true,
            repositoryOptions: new RequestOptions(),
        })
        draft.value.value = 'first'
        await flushPromises()
        expect(update).toHaveBeenCalledTimes(1)
        expect(update.mock.calls[0][0]).toEqual({ ...saved, value: 'newer' })
        respond[0]({ ok: true, data: [draft.value] })
        await flushPromises()
        handle.stop()
    })

    it('does not drop the queued edit to A when manually saving B', async () => {
        vi.useFakeTimers()
        const { store, update, respond } = fixture('manual-switch')
        const draft = ref({ ...saved })
        const handle = store.submit(draft, {}, { immediate: false, autoExecute: true, autoExecuteDebounce: 50 })
        try {
            draft.value.value = 'queued'
            handle.ignoreUpdates(() => {
                draft.value = { id: '42', value: 'manual' }
            })
            const manual = handle.execute()
            await vi.advanceTimersByTimeAsync(60)
            expect(update.mock.calls.map(([row]) => row)).toEqual([draft.value, { id: '17', value: 'queued' }])
            respond[0]({ ok: true, data: [draft.value] })
            respond[1]({ ok: true, data: [saved] })
            expect((await manual).isSuccess).toBe(true)
            expect(draft.value.id).toBe('42')
        }
        finally {
            handle.stop()
            vi.useRealTimers()
        }
    })

    it.each(['finish', 'stop', 'fail'])('coalesces edits until a slow create settles: %s', async (mode) => {
        vi.useFakeTimers()
        const { store, respond, fail, update, create } = fixture(`slow-create-${mode}`)
        const draft = ref<Row>({ value: 'initial' })
        const handle = store.submit(draft, {}, { autoExecute: true, autoExecuteDebounce: 50 })
        try {
            for (const edit of ['first', 'last']) {
                draft.value.value = edit
                await vi.advanceTimersByTimeAsync(60)
                expect(create).toHaveBeenCalledTimes(1)
                expect(update).not.toHaveBeenCalled()
            }
            if (mode === 'stop') {
                handle.stop()
            }
            if (mode === 'fail') {
                fail[0](new Error('Server did not confirm creation'))
            }
            else {
                respond[0]({ ok: true, data: [saved] })
            }
            await vi.advanceTimersByTimeAsync(60)
            expect(create).toHaveBeenCalledTimes(1)
            if (mode === 'finish') {
                expect(update).toHaveBeenCalledTimes(1)
                expect(update.mock.calls[0][0]).toEqual({ id: '17', value: 'last' })
                respond[1]({ ok: true, data: [{ ...saved, value: 'last' }] })
            }
            else {
                expect(update).not.toHaveBeenCalled()
            }
        }
        finally {
            handle.stop()
            vi.useRealTimers()
        }
    })

    it.each(['success', 'failure'])('waits for the first update after ID recovery and preserves the next edit on %s', async (outcome) => {
        const { store, create, update, respond, fail } = fixture(`sequence-${outcome}`)
        const draft = ref<Row>({ value: 'initial' })
        const handle = store.submit(draft, {}, { autoExecute: true, keepAlive: true })
        draft.value.value = 'first edit'
        await nextTick()
        respond[0]({ ok: true, data: [saved] })
        await handle
        await nextTick()
        expect(update).toHaveBeenCalledTimes(1)
        draft.value.value = 'last edit'
        await nextTick()
        expect(update).toHaveBeenCalledTimes(1)
        if (outcome === 'success') {
            respond[1]({ ok: true, data: [{ ...saved, value: 'first edit' }] })
        }
        else {
            fail[1](new Error('First edit failed'))
        }
        await flushPromises()
        expect(create).toHaveBeenCalledTimes(1)
        expect(update.mock.calls[1][0]).toEqual({ id: '17', value: 'last edit' })
        respond[2]({ ok: true, data: [{ ...saved, value: 'last edit' }] })
        handle.stop()
    })

    it('does not resubmit a copied model echo but still saves subsequent edits', async () => {
        const { store, respond } = fixture('copied-echo')
        const draft = ref<Row>({ value: 'A' })
        const wrapper = mount({
            render: () => h(store.SubmitProvider, {
                'modelValue': draft.value,
                'onUpdate:modelValue': (value: Row) => {
                    draft.value = { ...value }
                },
                'options': { immediate: true, autoExecute: true },
            }),
        })
        respond[0]({ ok: true, data: [saved] })
        await nextTick()
        await nextTick()
        expect(respond).toHaveLength(1)
        draft.value.value = 'edited'
        await nextTick()
        expect(respond).toHaveLength(2)
        respond[1]({ ok: true, data: [{ ...draft.value }] })
        await nextTick()
        await nextTick()
        expect(respond).toHaveLength(2)
        wrapper.unmount()
    })

    it('keeps the newest server response when the parent delays the model echo', async () => {
        const { store, respond } = fixture('delayed-echo')
        const wrapper = mount(store.SubmitProvider, { props: { modelValue: { value: 'draft' } } })
        const vm = wrapper.vm as unknown as { execute: () => Promise<unknown> }
        const first = vm.execute()
        const latest = vm.execute()
        const normalized = { id: '2', value: 'normalized', quantity: 3 }
        respond[1]({ ok: true, data: [normalized] })
        await latest
        respond[0]({ ok: true, data: [saved] })
        await first
        expect(wrapper.emitted('update:modelValue')).toEqual([[normalized]])
        wrapper.unmount()
    })

    it.each(['empty', 'copied', 'sanitized'])('writes the ID back after an explicit %s create', async (kind) => {
        const { store, respond, update } = fixture(`manual-${kind}`)
        const draft = ref<Row | undefined>(kind === 'empty' ? undefined : { value: ' A ' })
        const action = store.submit(draft, {}, { immediate: false, bindCreatePayload: kind === 'sanitized' })
        const input = kind === 'copied' ? { ...draft.value! } : { value: 'A' }
        const first = action.execute(input)
        respond[0]({ ok: true, data: [saved] })
        await first
        expect(draft.value).toEqual(saved)
        const second = action.execute()
        expect(update).toHaveBeenCalledTimes(1)
        respond[1]({ ok: true, data: [saved] })
        await second
    })

    it.each(['before', 'after'])('can save A again when returning %s its create finishes while B is pending', async (when) => {
        const { store, respond, update } = fixture(`pending-B-${when}`)
        const draft = ref<Row>({ value: 'A' })
        const original = draft.value
        const first = store.submit(draft)
        draft.value = { value: 'B' }
        const second = store.submit(draft)
        if (when === 'before') {
            draft.value = original
        }
        respond[0]({ ok: true, data: [saved] })
        await first
        if (when === 'after') {
            expect(draft.value).toEqual({ value: 'B' })
            draft.value = original
        }
        else {
            expect(draft.value.id).toBe('17')
        }
        draft.value.value = 'changed'
        const retry = store.submit(draft)
        expect(update.mock.calls[0]?.[0]).toEqual({ id: '17', value: 'changed' })
        respond[2]({ ok: true, data: [{ ...saved, value: 'changed' }] })
        await retry
        respond[1]({ ok: true, data: [{ id: '18', value: 'B' }] })
        await second
        expect(draft.value.id).toBe('17')
    })

    it('does not bind an unrelated keyless payload without opt-in', async () => {
        const { store, respond } = fixture('unrelated-create')
        const draft = ref<Row>({ value: 'B' })
        const handle = store.submit(draft, {}, { immediate: false })
        const request = handle.execute({ value: 'A' })
        respond[0]({ ok: true, data: [saved] })
        expect((await request).item).toEqual(saved)
        expect(draft.value).toEqual({ value: 'B' })
    })

    it('remembers a confirmed ID when its draft was not displayed at settlement', async () => {
        const { store, respond, update } = fixture('background-create')
        const draft = ref<Row>({ value: 'A' })
        const original = draft.value
        const first = store.submit(draft)
        draft.value = { value: 'B' }
        respond[0]({ ok: true, data: [saved] })
        await first
        expect(draft.value).toEqual({ value: 'B' })
        draft.value = original
        const second = store.submit(draft)
        expect(update.mock.calls[0]?.[0]).toEqual(saved)
        respond[1]({ ok: true, data: [saved] })
        await second
    })

    it('does not attach a generated ID after clearing a form with nonempty defaults', async () => {
        const { store, respond } = fixture('clear-defaults')
        const draft = ref<Row>({ value: 'A', quantity: 1 })
        const save = store.submit(draft)
        Object.assign(draft.value, { value: '', quantity: 1 })
        respond[0]({ ok: true, data: [saved] })
        await save
        expect(draft.value).toEqual({ value: '', quantity: 1 })
    })
})
