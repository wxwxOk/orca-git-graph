import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import type {} from 'orca/frame'

/**
 * Recursively removes object keys whose value is `undefined`.
 * Orca's IPC validator requires strict JSON values (`JsonValue`) and rejects
 * objects carrying explicit `undefined` properties with `invalid_params`.
 */
export function stripUndefined<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = stripUndefined(v)
    }
  }
  return out as T
}

export function requestPlugin<K extends keyof PluginRequests>(
  name: K,
  input?: PluginRequestInput<K>
): Promise<PluginRequestOutput<K>> {
  if (input === undefined) {
    return (orca.plugin.request as (n: string) => Promise<PluginRequestOutput<K>>)(String(name))
  }
  const cleaned = stripUndefined(input)
  return (orca.plugin.request as (n: string, i: unknown) => Promise<PluginRequestOutput<K>>)(
    String(name),
    cleaned
  )
}
