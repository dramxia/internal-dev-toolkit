import { pages } from './api'
import { object } from './shared'

/** 沿用控制台分页及分页停滞保护，保留只读资源的原始字段供解析。 */
export function listObjects(path: string, limit?: number): Promise<Record<string, unknown>[]> {
  return pages(path, object, limit)
}
