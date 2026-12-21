import { flushPromises } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { ref, watch } from 'vue'
import { defineStoreRepository } from '../src/index'
import { createTestRepository } from './repository'
import { fetchMock, manualRepository, setupStoreTest } from './utils'

type Entity = { id?: string, name?: string }
const repositoryHttp = createTestRepository<Entity>()
// a required path parameter: building the URL throws when `id` is missing
const repositoryHttpRequiredId = createTestRepository<Entity>(':id')

describe('error handling', () => {
    setupStoreTest()

    it.each([null, undefined, false, 0, '', 'bad response', { code: 42 }])('preserves a non-Error rejection for both readers: %j', async (reason) => {
        const { repository, fail } = manualRepository<Entity>()
        const { read } = defineStoreRepository<Entity>(repository, `rejected-${JSON.stringify(reason)}`)()
        const owner = read({})
        const joined = read({})
        fail[0](reason)
        const snapshots = await Promise.all([owner, joined])
        expect(fail).toHaveLength(1)
        for (const result of snapshots) {
            expect(result.aborted).toBe(false)
            expect(result.isError).toBe(true)
            expect(result.error).toBeInstanceOf(Error)
            expect(result.error?.cause).toBe(reason)
            expect(result.error).toBe(owner.error.value)
            expect(result.error).toBe(joined.error.value)
            expect(result.errors).toHaveLength(1)
        }
    })

    it.each(['revoked', 'throwing'])('settles a shared read rejected with a %s proxy and permits retry', async (kind) => {
        const { repository, fail, respond } = manualRepository<Entity>()
        const { read } = defineStoreRepository<Entity>(repository, `proxy-${kind}`)()
        const first = read({}, { keepAlive: true })
        const second = read({})
        const { proxy, revoke } = Proxy.revocable({}, {
            getPrototypeOf() {
                throw new Error('Prototype unavailable')
            },
        })
        if (kind === 'revoked') {
            revoke()
        }
        fail[0](proxy)
        for (const result of await Promise.all([first, second])) {
            expect(result.isError).toBe(true)
            expect(result.error).toBeInstanceOf(Error)
            expect(result.error?.cause === proxy).toBe(true)
            expect(result.error).toBe(first.error.value)
        }
        expect(first.isLoading.value).toBe(false)
        const retry = first.execute(true)
        respond[1]({ ok: true, data: [{ id: '1' }] })
        expect((await retry).isSuccess).toBe(true)
    })

    it.each(['submit', 'remove'])('preserves a null rejection from %s', async (action) => {
        const { repository, fail } = manualRepository<Entity>()
        const store = defineStoreRepository<Entity>(repository, `rejected-${action}`)()
        const mutation = action === 'submit' ? store.submit({ name: 'test' }) : store.remove({ id: '1' })
        fail[0](null)
        const result = await mutation
        expect(result.isError).toBe(true)
        expect(result.error).toBeInstanceOf(Error)
        expect(result.error?.cause).toBeNull()
        expect(mutation.error.value).toBe(result.error)
    })

    it('read sets the error state when the request fails', async () => {
        // 400 is not retried by ky, so a single mocked response is enough
        fetchMock.mockResponseOnce('Bad Request', { status: 400 })
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'error-read',
        )
        const { read } = useStore()
        const { isLoading, isError, isSuccess, error, errors } = read({
            id: '1',
        })
        expect(isLoading.value).toBe(true)
        await flushPromises()
        expect(isLoading.value).toBe(false)
        expect(isError.value).toBe(true)
        expect(isSuccess.value).toBe(false)
        expect(error.value).toBeInstanceOf(Error)
        expect(errors.value.length).toBeGreaterThan(0)
    })

    it('read succeeds with an empty array response', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'error-read-empty',
        )
        const { read } = useStore()
        const { isError, isSuccess, data } = read({ id: '1' })
        await flushPromises()
        expect(isError.value).toBe(false)
        expect(isSuccess.value).toBe(true)
        expect(data.value).toEqual([])
    })

    it('read errors when the response is missing the key property', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ name: 'no-id' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'error-read-missing-key',
        )
        const { read } = useStore()
        const { isError, isSuccess, error } = read({ id: '1' })
        await flushPromises()
        expect(isError.value).toBe(true)
        expect(isSuccess.value).toBe(false)
        expect(error.value?.message).toContain('id')
    })

    it('read in directory mode does not require the key property', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([{ name: 'no-id' }]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'error-read-directory-no-key',
        )
        const { read } = useStore()
        const { isError, isSuccess, data } = read(
            { id: '1' },
            { directory: true },
        )
        await flushPromises()
        expect(isError.value).toBe(false)
        expect(isSuccess.value).toBe(true)
        expect(data.value?.[0]?.name).toBe('no-id')
    })

    it('submit sets the error state when the request fails', async () => {
        fetchMock.mockResponseOnce('Bad Request', { status: 400 })
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'error-submit',
        )
        const { submit } = useStore()
        const { isError, isSuccess, error } = submit({ name: 'test' })
        await flushPromises()
        expect(isError.value).toBe(true)
        expect(isSuccess.value).toBe(false)
        expect(error.value).toBeInstanceOf(Error)
    })

    it('submit does not throw on an empty array response (clone of undefined)', async () => {
        fetchMock.mockResponseOnce(JSON.stringify([]))
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'error-submit-empty',
        )
        const { submit } = useStore()
        const payload = ref<Entity>({ name: 'test' })
        const { isError, isSuccess } = submit(payload)
        await flushPromises()
        // before the clone(undefined) guard this flipped to an error state
        expect(isError.value).toBe(false)
        expect(isSuccess.value).toBe(true)
    })

    it('remove sets the error state when the request fails', async () => {
        fetchMock.mockResponseOnce('Bad Request', { status: 400 })
        const useStore = defineStoreRepository<Entity>(
            repositoryHttp,
            'error-remove',
        )
        const { remove } = useStore()
        const { isError, isSuccess, error } = remove({ id: '1' })
        await flushPromises()
        expect(isError.value).toBe(true)
        expect(isSuccess.value).toBe(false)
        expect(error.value).toBeInstanceOf(Error)
    })

    it('read resolves with the error when the request cannot be built', async () => {
        const useStore = defineStoreRepository<Entity>(
            repositoryHttpRequiredId,
            'error-read-not-built',
        )
        const { read } = useStore()
        const result = read({})
        const { isError, error } = await result
        expect(isError).toBe(true)
        expect(error?.message).toContain('id')
        expect(result.isError.value).toBe(true)
        expect(fetchMock.mock.calls).toHaveLength(0)
    })

    it('preserves a request construction error when a synchronous watcher resets the retry', async () => {
        const { read, hashes } = defineStoreRepository<Entity>(repositoryHttpRequiredId, 'reset-build-error')()
        const first = read({ page: 1 }, { name: 'q', keepAlive: true })
        expect((await first).isError).toBe(true)
        const [key] = hashes.keys()
        let failure: Error | undefined
        const stop = watch(() => hashes.get(key), (entry) => {
            if (entry?.error) {
                failure = entry.error
                first.reset()
            }
        }, { flush: 'sync' })
        const retry = await first.execute(true)
        stop()
        expect(failure?.message).toContain('id')
        expect(retry.isError).toBe(true)
        expect(retry.error).toBe(failure)
        expect(retry.aborted).toBe(false)
        expect(retry.query?.params).toEqual({ page: 1 })
        expect(first.isError.value).toBe(false)
        expect(hashes.size).toBe(0)
        expect(fetchMock.mock.calls).toHaveLength(0)
    })

    it('submit resolves with the error when the request cannot be built', async () => {
        const useStore = defineStoreRepository<Entity>(
            repositoryHttpRequiredId,
            'error-submit-not-built',
        )
        const { submit } = useStore()
        const result = submit({ name: 'test' })
        const { isError, error } = await result
        expect(isError).toBe(true)
        expect(error?.message).toContain('id')
        expect(result.isError.value).toBe(true)
        expect(fetchMock.mock.calls).toHaveLength(0)
    })

    it('remove resolves with the error when the request cannot be built', async () => {
        const useStore = defineStoreRepository<Entity>(
            repositoryHttpRequiredId,
            'error-remove-not-built',
        )
        const { remove } = useStore()
        const result = remove({})
        const { isError, error } = await result
        expect(isError).toBe(true)
        expect(error?.message).toContain('id')
        expect(result.isError.value).toBe(true)
        expect(fetchMock.mock.calls).toHaveLength(0)
    })
})
