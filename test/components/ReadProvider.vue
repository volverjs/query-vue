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
const { ReadProvider } = useStoreRepository()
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
        <div v-if="item" data-test="item">
            {{ item }}
        </div>
    </ReadProvider>
</template>
