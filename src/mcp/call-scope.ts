import type { ServerContext } from '@modelcontextprotocol/server';
import { sourceScopeOf } from './tools.js';

/**
 * The source scope of one call's own credential ([ADR-0099](../../.ssot/ADR.md#adr-0099),
 * [ADR-0133](../../.ssot/ADR.md#adr-0133)): read off that call's `authInfo`; `fallbackScope`, the scope of the
 * credential the server was built with, is for a call with no HTTP request behind it. One rule for the
 * `contextator://` resources and the project skill, which are the same documents' two faces.
 */
export function callSourceScope(call: ServerContext, fallbackScope: string[] | null = null): string[] | null {
  const auth = call.http?.authInfo;
  return auth ? sourceScopeOf(auth) : fallbackScope;
}
