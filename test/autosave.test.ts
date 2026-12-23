import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, h, nextTick, ref, watch } from 'vue'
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

    it.each(['edit', 'replace', 'stop', 'rekey'])('reconciles only the first queued create ID after an ignored %s', async (change) => {
        const { store, create, update, respond } = fixture(`queued-first-${change}`)
        const draft = ref<Row>({ value: 'initial' })
        const handle = store.submit(draft, {}, { immediate: false, autoExecute: true })
        draft.value.value = 'queued'
        if (change === 'replace') {
            handle.ignoreUpdates(() => {
                draft.value = { value: 'replacement' }
            })
        }
        await flushPromises()
        expect(create.mock.calls[0][0]).toEqual({ value: 'queued' })
        if (change !== 'replace') {
            handle.ignoreUpdates(() => {
                draft.value.value = 'unsent'
            })
        }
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

    it.each(['dispose', 'replace'])('leaves the form alone after a change during the request: %s', async (change) => {
        const { store, respond } = fixture(`queued-owner-${change}`)
        const draft = ref<Row>({ value: 'initial' })
        const scope = effectScope()
        const handle = scope.run(() => store.submit(draft, {}, { immediate: false, autoExecute: true }))!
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
                draft.value = { value: 'unsent' }
            })
        }
        respond[0]({ ok: true, data: [saved] })
        await flushPromises()
        expect(draft.value).toEqual(change === 'dispose' ? { id: '17', value: 'unsent' } : { value: 'unsent' })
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
            // The same record is sent as it is now, always to the original target.
            expect(update.mock.calls[0][0]).toEqual({ id: '17', value: mode === 'replace' ? 'queued' : 'ignored' })
            expect(update.mock.calls[0][1]?.target).toBe('one')
            respond[0]({ ok: true, data: [{ ...saved, value: 'ignored' }] })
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
            // Once its delay has elapsed a save is under way: stop() does not drop it.
            if (mode !== 'fail') {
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

    it('sends the last edit after an update without waiting for it', async () => {
        const { store, create, update, respond } = fixture('sequence')
        const draft = ref<Row>({ value: 'initial' })
        const handle = store.submit(draft, {}, { autoExecute: true, keepAlive: true })
        draft.value.value = 'first edit'
        await flushPromises()
        respond[0]({ ok: true, data: [saved] })
        await flushPromises()
        draft.value.value = 'last edit'
        await flushPromises()
        expect(create).toHaveBeenCalledTimes(1)
        expect(update.mock.calls.map(([row]) => (row as Row).value)).toEqual(['first edit', 'last edit'])
        respond[2]({ ok: true, data: [{ ...saved, value: 'last edit' }] })
        respond[1]({ ok: true, data: [{ ...saved, value: 'first edit' }] })
        await flushPromises()
        expect(draft.value).toEqual({ id: '17', value: 'last edit' })
        handle.stop()
    })

    it('waits for the create when a synchronous watcher edits the draft as it starts', async () => {
        const { store, create, update, respond } = fixture('sync-edit')
        const draft = ref<Row>({ value: 'initial' })
        const handle = store.submit(draft, {}, { immediate: false, autoExecute: true })
        watch(handle.isLoading, () => {
            draft.value.value = 'edited'
        }, { flush: 'sync', once: true })
        const save = handle.execute()
        await flushPromises()
        respond[0]({ ok: true, data: [saved] })
        await save
        await flushPromises()
        expect(create).toHaveBeenCalledTimes(1)
        expect(update.mock.calls[0][0]).toEqual({ id: '17', value: 'edited' })
        handle.stop()
    })

    it('still sends the waiting edit when the component unmounts during the create', async () => {
        const { store, update, respond } = fixture('unmount-create')
        const draft = ref<Row>({ value: 'initial' })
        const scope = effectScope()
        scope.run(() => store.submit(draft, {}, { autoExecute: true }))
        draft.value.value = 'edited'
        await flushPromises()
        scope.stop()
        respond[0]({ ok: true, data: [saved] })
        await flushPromises()
        expect(update.mock.calls.map(([row]) => row)).toEqual([{ id: '17', value: 'edited' }])
        respond[1]({ ok: true, data: [saved] })
        await flushPromises()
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
        const action = store.submit(draft, {}, { immediate: false })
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

    it.each(['array', 'forced', 'single'])('does not repeat an unconfirmed create for a queued edit: %s', async (kind) => {
        for (const outcome of ['failure', 'aborted']) {
            const { store, create, respond, fail } = fixture(`unconfirmed-${kind}-${outcome}`)
            const row: Row = kind === 'forced' ? { id: '17', value: 'A' } : { value: 'A' }
            const draft = ref<Row | Row[]>(kind === 'array' ? [row] : row)
            const handle = store.submit(draft, {}, { autoExecute: true, keepAlive: true, action: kind === 'forced' ? 'create' : undefined })
            const edited = Array.isArray(draft.value) ? draft.value[0] : draft.value
            edited.value = 'queued'
            await flushPromises()
            if (outcome === 'failure') {
                fail[0](new Error('No confirmation'))
            }
            else {
                respond[0]({ ok: false, aborted: true })
            }
            await handle
            await flushPromises()
            expect(create).toHaveBeenCalledTimes(1)
            // A later edit is a new decision of the user, not a retry.
            edited.value = 'corrected'
            await flushPromises()
            expect(create).toHaveBeenCalledTimes(2)
            handle.stop()
        }
    })

    it.each(['array', 'no sync'])('does not drop an edit when a confirmed create cannot set the ID: %s', async (kind) => {
        const { store, create, respond } = fixture(`no-id-${kind}`)
        const draft = ref<Row | Row[]>(kind === 'array' ? [{ value: 'A' }] : { value: 'A' })
        const handle = store.submit(draft, {}, { autoExecute: true, keepAlive: true, disablePayloadSync: kind === 'no sync' })
        const row = Array.isArray(draft.value) ? draft.value[0] : draft.value
        row.value = 'queued'
        await flushPromises()
        expect(create).toHaveBeenCalledTimes(1)
        respond[0]({ ok: true, data: [saved] })
        await flushPromises()
        expect(create).toHaveBeenCalledTimes(2)
        expect(create.mock.calls[1][0]).toEqual(kind === 'array' ? [{ value: 'queued' }] : { value: 'queued' })
        handle.stop()
    })

    it('still saves queued edits to a keyless resource with a forced update', async () => {
        const { store, update, respond } = fixture('settings')
        const draft = ref<Row>({ value: 'A' })
        const handle = store.submit(draft, {}, { autoExecute: true, keepAlive: true, action: 'update' })
        draft.value.value = 'queued'
        await flushPromises()
        respond[0]({ ok: true, data: [saved] })
        await handle
        await flushPromises()
        expect(update).toHaveBeenCalledTimes(2)
        expect(update.mock.calls[1][0]).toMatchObject({ value: 'queued' })
        handle.stop()
    })

    it.each(['before', 'after'])('keeps the ID of a queued create if its hidden draft returns %s the response', async (when) => {
        const { store, create, update, respond } = fixture(`restored-${when}`)
        const draft = ref<Row>({ value: 'A' })
        const original = draft.value
        const handle = store.submit(draft, {}, { immediate: false, autoExecute: true })
        const show = (row: Row) => handle.ignoreUpdates(() => {
            draft.value = row
        })
        draft.value.value = 'queued'
        show({ value: 'other' })
        await flushPromises()
        if (when === 'before') {
            show(original)
        }
        respond[0]({ ok: true, data: [saved] })
        await flushPromises()
        if (when === 'after') {
            show(original)
        }
        const next = handle.execute()
        expect(create).toHaveBeenCalledTimes(1)
        expect(update.mock.calls[0][0]).toMatchObject({ id: '17' })
        respond[1]({ ok: true, data: [saved] })
        await next
        handle.stop()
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

    it.each(['field', 'form'])('distinguishes an emptied %s during a create', async (kind) => {
        const { store, respond } = fixture(`emptied-${kind}`)
        const draft = ref<Row>({ value: 'A', quantity: 1 })
        const save = store.submit(draft)
        Object.assign(draft.value, { value: '', quantity: kind === 'field' ? 1 : undefined })
        respond[0]({ ok: true, data: [saved] })
        await save
        expect(draft.value.id).toBe(kind === 'field' ? '17' : undefined)
        expect(draft.value.value).toBe('')
    })

    it('saves the edit to A when the user moves on while it waits for the create', async () => {
        vi.useFakeTimers()
        const { store, create, update, respond } = fixture('next-record')
        const draft = ref<Row>({ value: 'A' })
        const handle = store.submit(draft, {}, { autoExecute: true, autoExecuteDebounce: 50, keepAlive: true })
        try {
            for (const edit of ['edited A', 'last A']) {
                draft.value.value = edit
                await vi.advanceTimersByTimeAsync(60)
            }
            draft.value = { id: '42', value: 'B' }
            respond[0]({ ok: true, data: [saved] })
            await vi.advanceTimersByTimeAsync(60)
            expect(create).toHaveBeenCalledTimes(1)
            expect(update.mock.calls.map(([row]) => row)).toEqual(expect.arrayContaining([{ id: '17', value: 'last A' }, { id: '42', value: 'B' }]))
            expect(update).toHaveBeenCalledTimes(2)
            expect(draft.value).toEqual({ id: '42', value: 'B' })
        }
        finally {
            handle.stop()
            vi.useRealTimers()
        }
    })

    it.each(['create', 'waiting edit', 'update'])('does not cancel the save of one draft when another is saved: %s', async (kind) => {
        const { store, create, update, respond } = fixture(`two-drafts-${kind}`)
        const [reds, greens]: Row[] = kind === 'update'
            ? [{ id: '17', value: '' }, { id: '42', value: '' }]
            : [{ value: '' }, { value: '' }]
        const draft = ref(reds)
        const params = ref({ team: 'reds' })
        const handle = store.submit(draft, params, { immediate: false, autoExecute: true })
        const edit = async (value: string) => {
            draft.value.value = value
            await flushPromises()
        }
        const show = (row: Row, team: string) => handle.ignoreUpdates(() => {
            draft.value = row
            params.value = { team }
        })
        await edit('reds 1')
        if (kind === 'waiting edit') {
            await edit('reds 2')
        }
        show(greens, 'greens')
        await edit('greens 1')
        respond[0]({ ok: true, data: [{ ...saved, value: 'reds 1' }] })
        respond[1]({ ok: true, data: [{ id: '42', value: 'greens 1' }] })
        await flushPromises()
        expect(store.getItemByKey('17').value?.value).toBe('reds 1')
        expect(create).toHaveBeenCalledTimes(kind === 'update' ? 0 : 2)
        if (kind === 'waiting edit') {
            expect(update.mock.calls[0].slice(0, 2)).toMatchObject([{ id: '17', value: 'reds 2' }, { team: 'reds' }])
        }
        show(reds, 'reds')
        await edit('reds 3')
        expect(create).toHaveBeenCalledTimes(kind === 'update' ? 0 : 2)
        expect(update.mock.lastCall?.slice(0, 2)).toMatchObject([{ id: '17', value: 'reds 3' }, { team: 'reds' }])
        handle.stop()
    })

    it('keeps two drafts with the same ID apart when their params differ', async () => {
        vi.useFakeTimers()
        const { store, update, respond } = fixture('same-id')
        const [reds, greens]: Row[] = [{ id: '17', value: '' }, { id: '17', value: '' }]
        const draft = ref(reds)
        const params = ref({ team: 'reds' })
        const handle = store.submit(draft, params, { immediate: false, autoExecute: true, autoExecuteDebounce: 50 })
        const show = (row: Row, team: string) => handle.ignoreUpdates(() => {
            draft.value = row
            params.value = { team }
        })
        try {
            draft.value.value = 'reds'
            await vi.advanceTimersByTimeAsync(60)
            show(greens, 'greens')
            draft.value.value = 'greens'
            // back to the first draft before the save of the second starts
            show(reds, 'reds')
            await vi.advanceTimersByTimeAsync(60)
            expect(update.mock.calls.map(([row, target]) => [(row as Row).value, target?.team])).toEqual([['reds', 'reds'], ['greens', 'greens']])
            respond[1]({ ok: true, data: [{ id: '17', value: 'greens saved' }] })
            await vi.advanceTimersByTimeAsync(0)
            expect(draft.value).toEqual({ id: '17', value: 'reds' })
            // the first save was not cancelled
            respond[0]({ ok: true, data: [{ id: '17', value: 'reds saved' }] })
            await expect(update.mock.results[0].value.responsePromise).resolves.toMatchObject({ ok: true })
        }
        finally {
            handle.stop()
            vi.useRealTimers()
        }
    })

    it('still cancels the previous save of the same draft when its params change', async () => {
        const { store, respond } = fixture('same-draft')
        const draft = ref<Row>({ ...saved })
        const handle = store.submit(draft, {}, { immediate: false })
        const first = handle.execute(undefined, { team: 'reds' })
        const second = handle.execute(undefined, { team: 'greens' })
        expect((await first).aborted).toBe(true)
        respond[1]({ ok: true, data: [saved] })
        expect((await second).isSuccess).toBe(true)
    })

    it.each(['edit', 'ignored switch'])('uses the new ID if the create settles during the debounce: %s', async (then) => {
        vi.useFakeTimers()
        const { store, create, update, respond } = fixture(`settled-debounce-${then}`)
        const draft = ref<Row>({ value: 'A' })
        const handle = store.submit(draft, {}, { autoExecute: true, autoExecuteDebounce: 50, keepAlive: true })
        try {
            draft.value.value = 'edited A'
            respond[0]({ ok: true, data: [saved] })
            await vi.advanceTimersByTimeAsync(1)
            if (then === 'ignored switch') {
                handle.ignoreUpdates(() => {
                    draft.value = { id: '42', value: 'B' }
                })
            }
            await vi.advanceTimersByTimeAsync(60)
            expect(create).toHaveBeenCalledTimes(1)
            expect(update.mock.calls.map(([row]) => row)).toEqual([{ id: '17', value: 'edited A' }])
        }
        finally {
            handle.stop()
            vi.useRealTimers()
        }
    })

    it('never sends the params of the next record with the previous draft', async () => {
        const { store, update, respond } = fixture('route-change')
        const draft = ref<Row>({ ...saved })
        const params = ref<{ id?: string }>({ id: '17' })
        const handle = store.submit(draft, params, { immediate: false, autoExecute: true })
        draft.value.value = 'edited A'
        params.value = { id: '42' }
        draft.value = { id: '42', value: 'B' }
        await flushPromises()
        expect(update.mock.calls.map(([row, target]) => [(row as Row).id, target?.id])).toEqual([['42', '42']])
        respond[0]({ ok: true, data: [draft.value] })
        await flushPromises()
        handle.stop()
    })

    it('does not reopen an editor closed while an autosave was queued', async () => {
        const { store, update, respond } = fixture('closed-editor')
        const draft = ref<Row | undefined>({ ...saved })
        const handle = store.submit(draft, {}, { immediate: false, autoExecute: true })
        draft.value!.value = 'queued'
        handle.ignoreUpdates(() => {
            draft.value = undefined
        })
        await flushPromises()
        expect(update.mock.calls[0][0]).toEqual({ id: '17', value: 'queued' })
        respond[0]({ ok: true, data: [saved] })
        await flushPromises()
        expect(draft.value).toBeUndefined()
        handle.stop()
    })

    it.each(['before', 'after'])('still saves a queued edit if a partial update settles %s the debounce', async (when) => {
        vi.useFakeTimers()
        const { store, update, respond } = fixture(`partial-${when}`)
        const draft = ref<Row>({ ...saved })
        const handle = store.submit(draft, {}, { immediate: false, autoExecute: true, autoExecuteDebounce: 50 })
        try {
            draft.value.value = 'edited'
            void handle.execute({ id: '17', value: 'A', quantity: 2 })
            const settle = () => respond[0]({ ok: true, data: [{ ...saved, quantity: 2 }] })
            if (when === 'before') {
                settle()
            }
            await vi.advanceTimersByTimeAsync(60)
            expect(update.mock.calls.map(([row]) => (row as Row).value)).toEqual(['A', 'edited'])
            if (when === 'after') {
                settle()
            }
            respond[1]({ ok: true, data: [{ ...saved, value: 'edited' }] })
            await vi.advanceTimersByTimeAsync(60)
            expect(draft.value.value).toBe('edited')
        }
        finally {
            handle.stop()
            vi.useRealTimers()
        }
    })

    it('writes back a create whose payload carries a client-generated ID', async () => {
        const { store, create, respond } = fixture('client-id')
        const draft = ref<Row>({ value: 'A' })
        const handle = store.submit(draft, {}, { immediate: false, action: 'create' })
        const save = handle.execute({ ...draft.value, id: '17' })
        expect(create).toHaveBeenCalledTimes(1)
        respond[0]({ ok: true, data: [saved] })
        await save
        expect(draft.value).toEqual(saved)
    })
})
