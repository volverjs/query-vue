import { HttpClient, RepositoryHttp } from '@volverjs/data'

// Absolute templates work with both data 2 (prefixUrl) and data 3 (prefix).
export function createTestRepository<T>(template = ':id?') {
    return new RepositoryHttp<T>(new HttpClient(), `https://myapi.com/v1/${template}`)
}
