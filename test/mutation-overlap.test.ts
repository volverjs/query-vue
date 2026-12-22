import { describe, expect, it } from 'vitest'
import { effectScope, ref, watch } from 'vue'
import { defineStoreRepository } from '../src/index'
import { manualRepository, setupStoreTest } from './utils'

type Entity = { id: string, value?: string }

describe('mutation settlement', () => {
    setupStoreTest()

    it.each(['submit', 'remove'])('preserves the %s result when a terminal watcher reuses the query name', async (action) => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `terminal-${action}`)()
        const options = { name: 'q', keepAlive: true }
        const start = (id: string) => action === 'submit'
            ? store.submit({ id }, {}, options)
            : store.remove({ id }, options)
        const first = start('1')
        const [key] = store.hashes.keys()
        let next: typeof first | undefined
        const stop = watch(() => store.hashes.get(key), () => {
            stop()
            next = start('2')
        }, { flush: 'sync' })
        respond[0]({ ok: true, data: [{ id: '1' }] })
        const result = await first
        expect(result.isSuccess).toBe(true)
        expect(result.aborted).toBe(false)
        expect(result.query?.params.id).toBe('1')
        expect(result.query?.isLoading).toBe(false)
        expect(next?.isLoading.value).toBe(true)
        respond[1]({ ok: true, data: [{ id: '2' }] })
        expect((await next)?.isSuccess).toBe(true)
        expect(first.query.value?.params.id).toBe('2')
    })

    it.each(['success', 'failure', 'empty', 'invalid'])('keeps a late submit %s out of a newer result and payload', async (outcome) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `late-submit-${outcome}`)()
        const payload = ref({ id: '1', value: 'draft' })
        const first = store.submit(payload, {}, { keepAlive: true })
        const latest = first.execute({ id: '1', value: 'new' })
        respond[1]({ ok: true, data: [{ id: '1', value: 'new' }], metadata: { revision: 2 } })
        expect((await latest).item?.value).toBe('new')
        if (outcome === 'failure') {
            fail[0](new Error('Late failure'))
        }
        else if (outcome === 'empty') {
            respond[0]({ ok: true })
        }
        else if (outcome === 'invalid') {
            respond[0]({ ok: true, data: [{ id: '' }] })
        }
        else {
            respond[0]({ ok: true, data: [{ id: '1', value: 'old' }], metadata: { revision: 1 } })
        }
        const result = await first
        expect(result.isSuccess).toBe(outcome === 'success')
        expect(result.isError).toBe(outcome !== 'success')
        expect(result.item?.value).toBe(outcome === 'success' ? 'old' : undefined)
        expect(first.isSuccess.value).toBe(true)
        expect(first.metadata.value?.revision).toBe(2)
        expect(store.getItemByKey('1').value?.value).toBe('new')
        expect(payload.value.value).toBe('new')
    })

    it.each(['submit', 'remove'])('keeps a newer %s pending after an earlier failure', async (action) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `pending-${action}`)()
        const start = () => action === 'submit' ? store.submit({ id: '1' }) : store.remove({ id: '1' })
        const first = start()
        const latest = start()
        const error = new Error('First request failed')
        fail[0](error)
        expect((await first).error).toBe(error)
        expect(latest.isLoading.value).toBe(true)
        expect(latest.isError.value).toBe(false)
        respond[1]({ ok: true, data: [{ id: '1' }] })
        expect((await latest).isSuccess).toBe(true)
    })

    it('syncs two independent create payloads even when their params share a hash', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'independent-drafts')()
        const a = ref({ id: '', value: 'a' })
        const b = ref({ id: '', value: 'b' })
        const first = store.submit(a)
        const second = store.submit(b)
        respond[1]({ ok: true, data: [{ id: '2', value: 'b' }] })
        respond[0]({ ok: true, data: [{ id: '1', value: 'a' }] })
        await Promise.all([first, second])
        expect(a.value.id).toBe('1')
        expect(b.value.id).toBe('2')
        expect(second.item.value?.id).toBe('2')
    })

    it('keeps a shared payload at the latest submission across actions', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'shared-draft')()
        const draft = ref({ id: '1', value: 'draft' })
        const first = store.submit(draft)
        const second = store.submit(draft)
        respond[1]({ ok: true, data: [{ id: '1', value: 'new' }] })
        respond[0]({ ok: true, data: [{ id: '1', value: 'old' }] })
        await Promise.all([first, second])
        expect(draft.value.value).toBe('new')
    })

    it('updates a live read after the submit query is swept without recreating its hash', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'swept-update')()
        const active = store.read({}, { keepAlive: true })
        respond[0]({ ok: true, data: [{ id: '1', value: 'old' }] })
        await active
        const update = store.submit({ id: '1', value: 'edit' })
        update.cleanup()
        store.cleanUp()
        respond[1]({ ok: true, data: [{ id: '1', value: 'saved' }] })
        await update
        expect(active.item.value?.value).toBe('saved')
        expect(store.hashes.size).toBe(1)
    })

    it.each(['submit', 'remove'])('applies a confirmed %s despite a later failure', async (action) => {
        for (const order of ['older-first', 'newer-first', 'construction', 'reload']) {
            const { repository, respond, fail } = manualRepository<Entity>()
            const store = defineStoreRepository<Entity>(repository, `confirmed-${action}-${order}`)()
            const live = store.read({}, { keepAlive: true })
            respond[0]({ ok: true, data: [{ id: '1', value: 'cached' }] })
            await live
            const start = () => action === 'submit'
                ? store.submit({ id: '1', value: 'edit' })
                : store.remove({ id: '1' })
            const first = start()
            const error = new Error('Second operation failed')
            if (order === 'construction') {
                const reject = () => {
                    throw error
                }
                repository.update = reject
                repository.remove = reject
            }
            const second = start()
            const success = () => respond[1]({ ok: true, data: [{ id: '1', value: 'saved' }] })
            if (order === 'older-first') {
                success()
                await first
                expect(second.isLoading.value).toBe(true)
            }
            if (order !== 'construction') {
                fail[2](error)
            }
            expect((await second).error).toBe(error)
            if (order === 'reload') {
                const refresh = live.execute(true)
                respond[3]({ ok: true, data: [{ id: '1', value: 'reloaded' }] })
                await refresh
            }
            if (order !== 'older-first') {
                success()
            }
            expect((await first).isSuccess).toBe(true)
            expect(second.error.value).toBe(error)
            const confirmed = action === 'remove' ? undefined : 'saved'
            expect(live.item.value?.value, order).toBe(order === 'reload' ? 'reloaded' : confirmed)
        }
    })

    it('protects the saved row while a synchronous draft watcher cleans up', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'sync-sweep-draft')()
        const draft = ref({ id: '', value: 'draft' })
        const stop = watch(draft, () => store.cleanUp(), { flush: 'sync' })
        const save = store.submit(draft, {}, { keepAlive: true })
        respond[0]({ ok: true, data: [{ id: '1', value: 'saved' }] })
        const result = await save
        stop()
        expect(result.item?.value).toBe('saved')
        expect(save.item.value).toEqual(result.item)
        expect(store.items.get('1')).toEqual(result.item)
    })

    it.each([false, true])('reconciles an earlier create ID without losing newer edits (failure first: %s)', async (failureFirst) => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `create-id-${failureFirst}`)()
        const draft = ref({ id: '', value: 'initial' })
        const first = store.submit(draft)
        draft.value.value = 'edited'
        const next = store.submit(draft)
        const success = () => respond[0]({ ok: true, data: [{ id: '1', value: 'initial' }] })
        if (!failureFirst) {
            success()
            await first
        }
        fail[1](new Error('Second create failed'))
        expect((await next).isError).toBe(true)
        if (failureFirst) {
            success()
        }
        expect((await first).item?.id).toBe('1')
        expect(draft.value).toEqual({ id: '1', value: 'edited' })
        const retry = store.submit(draft)
        expect(retry.query.value?.params.id).toBe('1')
        respond[2]({ ok: true, data: [draft.value] })
        await retry
    })

    it('uses the first confirmed ID when three manual creates finish out of order', async () => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'three-creates')()
        const draft = ref({ id: '', value: 'initial' })
        const first = store.submit(draft)
        const second = store.submit(draft)
        const third = store.submit(draft)
        draft.value.value = 'edited'
        fail[2](new Error('Last create failed'))
        await third
        respond[0]({ ok: true, data: [{ id: '1' }] })
        await first
        respond[1]({ ok: true, data: [{ id: '2' }] })
        await second
        expect(draft.value).toEqual({ id: '1', value: 'edited' })
    })

    it.each(['01', '10'])('fills the form with the first create confirmed after a double click: %s', async (order) => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `double-click-${order}`)()
        const draft = ref({ id: '', value: 'draft' })
        const action = store.submit(draft, {}, { immediate: false })
        const saves = [action.execute(), action.execute()]
        for (const index of [...order].map(Number)) {
            respond[index]({ ok: true, data: [{ id: `${index}`, value: `server ${index}` }] })
            await saves[index]
        }
        expect(draft.value).toEqual({ id: order[0], value: `server ${order[0]}` })
    })

    it('returns a saved row without replacing a later reload of that item', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'submit-before-reload')()
        const save = store.submit({ id: '1' })
        const reload = store.read({}, { keepAlive: true })
        respond[1]({ ok: true, data: [{ id: '1', value: 'reloaded' }] })
        await reload
        respond[0]({ ok: true, data: [{ id: '1', value: 'saved' }] })
        expect((await save).item?.value).toBe('saved')
        expect(reload.item.value?.value).toBe('reloaded')
    })

    it.each(['replace', 'clear', 'edit', 'rekey'])('preserves a draft changed during a pending save: %s', async (change) => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `draft-target-${change}`)()
        const draft = ref<Entity | undefined>({ id: '1', value: 'original' })
        const save = store.submit(draft)
        if (change === 'replace') {
            draft.value = { id: '2', value: 'another record' }
        }
        else if (change === 'clear') {
            draft.value = undefined
        }
        else if (change === 'rekey') {
            draft.value!.id = '2'
        }
        else {
            draft.value!.value = 'edited'
        }
        const current = draft.value
        const saved = { id: '1', value: 'saved' }
        respond[0]({ ok: true, data: [saved] })
        expect((await save).item).toEqual(saved)
        expect(store.getItemByKey('1').value).toEqual(saved)
        expect(draft.value).toBe(current)
    })

    it('does not replace a shared draft after the submitting scope has been disposed', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'disposed-editor')()
        const draft = ref({ id: '1', value: 'original' })
        const scope = effectScope()
        const save = scope.run(() => store.submit(draft))!
        scope.stop()
        draft.value.value = 'edited in a different component'
        respond[0]({ ok: true, data: [{ id: '1', value: 'saved' }] })
        expect((await save).item?.value).toBe('saved')
        expect(draft.value.value).toBe('edited in a different component')
    })

    it('fills only the assigned ID when the draft was edited after a create started', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'create-edited-draft')()
        const draft = ref({ id: '', value: 'first' })
        const save = store.submit(draft)
        draft.value.value = 'unsent edit'
        respond[0]({ ok: true, data: [{ id: '1', value: 'first' }] })
        expect((await save).item?.value).toBe('first')
        expect(draft.value).toEqual({ id: '1', value: 'unsent edit' })
        const next = store.submit(draft)
        expect(next.query.value?.params.id).toBe('1')
        respond[1]({ ok: true, data: [draft.value] })
        await next
    })

    it('never applies an earlier create ID to a different draft in the same ref', async () => {
        const { repository, respond, fail } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'different-draft')()
        const draft = ref({ id: '', value: 'initial' })
        const first = store.submit(draft)
        draft.value = { id: '', value: 'different' }
        const second = store.submit(draft)
        fail[1](new Error('Second create failed'))
        await second
        respond[0]({ ok: true, data: [{ id: '1', value: 'initial' }] })
        await first
        expect(draft.value).toEqual({ id: '', value: 'different' })
    })

    it('does not evict a reloaded row when an older removal settles last', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'late-remove')()
        const first = store.remove({ id: '1' })
        const latest = store.remove({ id: '1' })
        respond[1]({ ok: true })
        await latest
        const active = store.read({}, { keepAlive: true })
        respond[2]({ ok: true, data: [{ id: '1', value: 'new' }] })
        await active
        respond[0]({ ok: true })
        expect((await first).isSuccess).toBe(true)
        expect(active.item.value?.value).toBe('new')
    })

    it('returns a swept submit without recreating a hash or orphaned rows', async () => {
        const { repository, respond } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, 'swept-submit')()
        const first = store.submit({ id: '1' })
        first.cleanup()
        store.cleanUp()
        const stop = watch(store.getItemByKey('1'), () => store.cleanUp(), { flush: 'sync' })
        respond[0]({ ok: true, data: [{ id: '1', value: 'saved' }] })
        const result = await first
        stop()
        expect(result.isSuccess).toBe(true)
        expect(result.item?.value).toBe('saved')
        expect(store.queries.size).toBe(0)
        expect(store.hashes.size).toBe(0)
        expect(store.items.size).toBe(0)
    })
})
