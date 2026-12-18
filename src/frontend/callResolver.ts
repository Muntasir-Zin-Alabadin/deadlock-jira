/**
 * Thin wrapper around @forge/bridge `invoke`.
 *
 * The bridge types allow a response that is either the resolver's return value or an
 * object of the form `{ body, metadata }`. Our resolvers never return a `body` key, so
 * we can safely unwrap the second form and always hand callers the plain value.
 */
import { invoke } from '@forge/bridge';

export async function callResolver<T>(
  functionKey: string,
  payload?: Record<string, unknown>,
): Promise<T> {
  const response: unknown = await invoke(functionKey, payload);
  if (response !== null && typeof response === 'object' && 'body' in response) {
    return (response as { body: T }).body;
  }
  return response as T;
}
