import type { Repository } from '@volverjs/data'
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { effectScope, h, nextTick, readonly, ref, toRaw } from 'vue'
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

    it.each([new Set([1]), new Map([['a', 1]]), new Date(1), new Date(Number.NaN), new URL('https://a.test'), new Uint8Array([1]), new URLSearchParams('a=1'), new Headers({ a: '1' }), new Blob(['a'])])('does not loop on the provider echo of a native value: %s', async (extra) => {
        const { repository, respond } = manualRepository<object>()
        const store = defineStoreRepository<object>(repository, `native-echo-${extra}`, { keyProperty: 'id' as never })()
        const draft = ref<object>({ ...saved, extra })
        const wrapper = mount({
            render: () => h(store.SubmitProvider, {
                'modelValue': draft.value,
                'onUpdate:modelValue': (value: object) => {
                    draft.value = value
                },
                'options': { immediate: true, autoExecute: true },
            }),
        })
        respond[0]({ ok: true, data: [{ ...saved, extra }] })
        await flushPromises()
        expect(respond).toHaveLength(1)
        wrapper.unmount()
    })

    it('observes parent edits while a provider echo is delayed and ignores the stale echo', async () => {
        const { store, respond } = fixture('parent-handoff')
        const draft = ref({ ...saved })
        const echoes: Row[] = []
        const wrapper = mount({
            render: () => h(store.SubmitProvider, {
                'modelValue': draft.value,
                'onUpdate:modelValue': (value: Row) => echoes.push({ ...value }),
                'options': { immediate: true, autoExecute: true },
            }),
        })
        respond[0]({ ok: true, data: [{ ...saved, value: 'first' }] })
        await flushPromises()
        draft.value.value = 'second'
        await flushPromises()
        expect(respond).toHaveLength(2)
        respond[1]({ ok: true, data: [{ ...saved, value: 'second' }] })
        await flushPromises()
        expect(echoes.map(item => item.value)).toEqual(['first', 'second'])
        draft.value = echoes[1]
        await flushPromises()
        draft.value = echoes[0]
        await flushPromises()
        expect(respond).toHaveLength(2)
        draft.value.value = 'third'
        await flushPromises()
        expect(respond).toHaveLength(3)
        respond[2]({ ok: true, data: [draft.value] })
        await flushPromises()
        wrapper.unmount()
    })

    it.each(['creator', 'caller'])('binds a manual save to the creating scope, stopping the %s', async (stopped) => {
        const { store, respond } = fixture(`scope-${stopped}`)
        const creator = effectScope()
        const caller = effectScope()
        const draft = ref({ ...create })
        const action = creator.run(() => store.submit(draft, {}, { immediate: false }))!
        const save = caller.run(() => action.execute())!
        const scope = stopped === 'creator' ? creator : caller
        scope.stop()
        const normalized = { ...saved, value: 'server' }
        respond[0]({ ok: true, data: [normalized] })
        expect((await save).isSuccess).toBe(true)
        // The record keeps its identity, the form keeps its content.
        expect(draft.value).toEqual(stopped === 'creator' ? { ...create, id: '17' } : normalized)
        creator.stop()
        caller.stop()
    })

    it.each(['one', 7, 0])('synchronizes a primitive payload %s with a custom key', async (value) => {
        const { repository, respond } = manualRepository<string | number>()
        const store = defineStoreRepository<string | number>(repository, `primitive-${value}`, { keyProperty: item => item })()
        const draft = ref<string | number>(value)
        const action = store.submit(draft)
        respond[0]?.({ ok: true, data: ['confirmed'] })
        expect((await action).isSuccess).toBe(true)
        expect(draft.value).toBe('confirmed')
    })

    it.each(['field', 'symbol'])('does not block a request if draft tracking cannot inspect a %s', async (kind) => {
        const { store, respond } = fixture(`unreadable-${kind}`)
        const draft = ref({ ...saved })
        const field = kind === 'field' ? 'price' : Symbol('price')
        Object.defineProperty(draft.value, field, {
            configurable: true,
            enumerable: true,
            get() {
                throw new Error('Unavailable')
            },
        })
        const first = store.submit(draft)
        respond[0]?.({ ok: true, data: [{ ...saved, value: 'confirmed' }] })
        expect((await first).isSuccess).toBe(true)
        expect(draft.value.value).toBe('A')
        Reflect.deleteProperty(toRaw(draft.value), field)
        const next = store.submit(draft)
        respond[1]({ ok: true, data: [{ ...saved, value: 'retry' }] })
        await next
        expect(draft.value.value).toBe('retry')
    })

    it('still sends the initial save if an automatic watcher cannot inspect the draft', async () => {
        const { store, respond } = fixture('auto-getter')
        const draft = ref({ ...saved, get optional() {
            throw new Error('Unavailable')
        } })
        const first = store.submit(draft, {}, { autoExecute: true })
        respond[0]?.({ ok: true, data: [saved] })
        expect((await first).isSuccess).toBe(true)
        first.stop()
    })

    it('follows a replacement prop even if deep observation failed on the first draft', async () => {
        const { store, respond, repository } = fixture('replacement-after-getter')
        const modelValue = ref({ ...saved, get optional() {
            throw new Error('Unavailable')
        } })
        let sent: unknown
        const update = repository.update
        repository.update = (...args) => {
            sent = args[0]
            return update(...args)
        }
        const wrapper = mount(store.SubmitProvider, { props: { modelValue: modelValue.value } })
        const next = { id: '42', value: 'B' }
        await wrapper.setProps({ modelValue: next })
        const action = wrapper.vm as unknown as { execute: () => Promise<unknown> }
        const save = action.execute()
        respond[0]({ ok: true, data: [next] })
        await save
        expect(sent).toEqual(next)
        wrapper.unmount()
    })

    it.each([false, true])('sends an explicit payload even when the draft comparison throws (array: %s)', async (array) => {
        const { store, respond } = fixture(`compare-${array}`)
        const source = {
            ...create,
            get optional() {
                throw new Error('Unavailable')
            },
        }
        const input = { ...create, optional: 1 }
        const draft = ref(array ? [source] : source)
        const original = draft.value
        const handle = store.submit(draft, {}, { immediate: false })
        const request = handle.execute(array ? [input] : input)
        respond[0]?.({ ok: true, data: [saved] })
        expect((await request).isSuccess).toBe(true)
        expect(draft.value).toBe(original)
        handle.cleanup()
    })

    it.each(['symbol', 'length'])('does not suppress a provider edit to a %s as a model echo', async (change) => {
        const field = Symbol('value')
        const initial = { ...saved, [field]: 'before', tags: [] as string[] }
        const { repository, respond } = manualRepository<typeof initial>()
        const store = defineStoreRepository<typeof initial>(repository, `echo-${change}`)()
        const wrapper = mount(store.SubmitProvider, {
            props: { modelValue: initial, options: { immediate: true, autoExecute: true } },
        })
        respond[0]({ ok: true, data: [initial] })
        await flushPromises()
        const replacement = { ...initial, tags: [] as string[] }
        if (change === 'symbol') {
            replacement[field] = 'after'
        }
        else {
            replacement.tags.length = 3
        }
        await wrapper.setProps({ modelValue: replacement })
        await flushPromises()
        expect(respond).toHaveLength(2)
        respond[1]({ ok: true, data: [replacement] })
        await flushPromises()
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

    describe('rows that are class instances', () => {
        class Address {
            constructor(public city: string) {}
        }
        class User {
            address = new Address('Rome')
            total = 1n
            self = this
            constructor(public id: string) {}

            get label() {
                return `${this.id} ${this.address.city}`
            }

            toJSON() {
                return { user_id: this.id }
            }
        }
        class Cloneable {
            tags = ['server']
            constructor(public id: string) {}

            get label() {
                return `${this.id} ${this.tags}`
            }

            clone() {
                return Object.assign(new Cloneable(this.id), this)
            }
        }
        class Order {
            address = new Address('Rome')
            lines = [new Address('Turin')]
            notes = [{ text: 'server' }]
            constructor(public id: string) {}

            clone() {
                return Object.assign(new Order(this.id), { notes: [...this.notes] })
            }
        }
        class Bound extends Address {
            constructor(public id: string) {
                super('Rome')
            }

            move = (city: string) => {
                this.city = city
            }
        }
        class PrivateKey {
            #id = '17'
            value = 'A'
            get id() {
                return this.#id
            }
        }

        async function save(name: string, row: object, isArray = false) {
            const { repository, respond } = manualRepository<any>()
            const store = defineStoreRepository<any>(repository, name, { cleanUpEvery: false })()
            const draft = ref<any>(isArray ? [{ id: '' }] : { id: '' })
            const first = store.submit(draft)
            respond[0]({ ok: true, data: [row] })
            return { store, draft, item: (await first).item }
        }

        it.each([false, true])('does not share them between the form and the cache (array: %s)', async (isArray) => {
            const { store, draft, item } = await save(`class-${isArray}`, new User('17'), isArray)
            const form = [draft.value].flat()[0]
            expect(item).toBeInstanceOf(User)
            expect(form).toEqual(new User('17'))
            expect(toRaw(form.self)).toBe(toRaw(form))
            form.address.city = 'Milan'
            expect(form.label).toBe('17 Milan')
            expect(store.getItemByKey('17').value.label).toBe('17 Rome')
        })

        it('keeps the references to the array that contains them', async () => {
            const rows: object[] = [new User('17')]
            Object.assign(rows[0], { siblings: rows })
            const { repository, respond } = manualRepository<any>()
            const store = defineStoreRepository<any>(repository, 'class-siblings', { cleanUpEvery: false })()
            const draft = ref<any>([{ id: '' }])
            const first = store.submit(draft)
            respond[0]({ ok: true, data: rows })
            await first
            expect(toRaw(draft.value[0].siblings)).toBe(toRaw(draft.value))
        })

        it('keeps the copy made by their clone()', async () => {
            const { store, draft } = await save('class-clone', new Cloneable('17'))
            draft.value.tags[0] = 'local'
            expect(draft.value.label).toBe('17 local')
            expect(store.getItemByKey('17').value.label).toBe('17 server')
        })

        it('does not share the instances nested in a row with clone()', async () => {
            const { store, draft } = await save('class-nested', new Order('17'))
            draft.value.address.city = 'Milan'
            draft.value.lines[0].city = 'Milan'
            draft.value.notes[0].text = 'local'
            expect(store.getItemByKey('17').value).toEqual(new Order('17'))
        })

        it('does not loop when a provider receives them back', async () => {
            // The third request never settles, so that a loop fails the test instead of blocking it.
            const response = Promise.resolve({ ok: true, data: [new Cloneable('17')] })
            const request = vi.fn(() => ({ responsePromise: request.mock.calls.length > 2 ? new Promise<never>(() => {}) : response }))
            const repository = { create: request, update: request } as unknown as Repository<any>
            const store = defineStoreRepository<any>(repository, 'class-echo', { cleanUpEvery: false })()
            const draft = ref<any>({ id: '' })
            const wrapper = mount({
                render: () => h(store.SubmitProvider, {
                    'modelValue': draft.value,
                    'onUpdate:modelValue': (value: unknown) => {
                        draft.value = value
                    },
                    'options': { immediate: false, autoExecute: true },
                }),
            })
            for (const [i, id] of ['a', 'b'].entries()) {
                draft.value.tags = [id]
                for (let turn = 0; turn < 5; turn++) {
                    await flushPromises()
                }
                expect(request).toHaveBeenCalledTimes(i + 1)
            }
            draft.value = new Cloneable('17')
            await nextTick()
            expect(request).toHaveBeenCalledTimes(3)
            wrapper.unmount()
        })

        it.each([
            ['a private key', () => new PrivateKey()],
            ['a function bound to it', () => new Bound('17')],
            ['no way to change', () => Object.freeze(new User('17'))],
            ['a hidden symbol', () => Object.defineProperty(new User('17'), Symbol('state'), { value: 1 })],
        ])('keeps the instance itself with %s', async (name, row) => {
            const { draft, item } = await save(`class-${name}`, row())
            expect(toRaw(draft.value)).toBe(toRaw(item))
        })
    })
})
