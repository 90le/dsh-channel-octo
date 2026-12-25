/**
 * Phase 0 v3.0 browser entry thin shell stub.
 * Built via esbuild into dist/client/entry.js wrapped in window.__ModuleLoader__.load(...).
 */
import { type DshClientContext, OFFICIAL_OCTO_API } from '../contracts/index.ts'

export const inject = ['slots', 'sessions', 'workspaces', 'uiWorkspace', 'locale'] as const
export const DEFAULT_ENDPOINT = OFFICIAL_OCTO_API

export function apply(_ctx: DshClientContext): void {
  // Phase 4 wires the full sidebar entry, Settings shortcut card, and lazy studio loader.
}
