<script lang="ts" setup>
import { ref } from 'vue'
import { defineStoreRepository } from '../../src'
import { createTestRepository } from '../repository'

type Entity = { id: string }

const repositoryHttp = createTestRepository<Entity>()
const useStoreRepository = defineStoreRepository(
    repositoryHttp,
    'read-provider',
)
const { ReadProvider, RemoveProvider } = useStoreRepository()
const params = ref({ id: '12345' })
</script>

<template>
    <ReadProvider v-slot="{ isLoading, error, item }" v-bind="{ params }">
        <div v-if="isLoading" data-test="loading">
            Loading...
        </div>
        <div v-if="error" data-test="error">
            {{ error }}
        </div>
        <RemoveProvider
            v-if="item"
            v-slot="{ execute }"
            :params="{ id: item.id }"
        >
            <button data-test="remove-button" @click="execute()">
                Remove
            </button>
        </RemoveProvider>
    </ReadProvider>
</template>
