/**
 * dsh-peers — host adapter for DeepSeek Harness.
 *
 * Imports the two host packages the tools need and hands everything else to
 * `createSessionLink` (lib/link.js, host-free). Mounted from the bundle patch
 * at the profile root, so every session of the profile gets the seven tools
 * without touching any agent preset:
 *
 *   register_name, list_peers, whoami, send, ask, reply_to, unread
 *
 * Delivery goes through `ctx.sessionController.resolveAgent()` (the same path
 * the built-in `session_send_message` tool uses): a live Agent is reused, a cold
 * session is restored from its own record, an archived target is refused.
 * State (names, inbox, pending asks) is in memory per process; the nickname
 * registry is persisted to ~/.dsh/dsh-peers/peers.json.
 *
 * @module dsh-peers
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createSessionLink, TOOL_NAMES } from './link.js'

/** Plugin name (the loader row id in the bundle patch). */
export const name = 'dsh-peers'

/**
 * Hard dependency: the tool registry. Services used at call time
 * (`sessionController`, `agents`, `workspaceRegistry`) and the logger are
 * resolved lazily through `ctx.get()`, so a profile lacking one still mounts
 * the plugin and answers with an actionable refusal instead of vanishing.
 */
export const inject = ['tools']

export { TOOL_NAMES }

/**
 * Mount the plugin.
 *
 * @param {object} ctx - Cordis plugin context.
 * @param {object} [config] - optional patch config (`{ stateDir? }`).
 */
export function apply(ctx, config) {
  const link = createSessionLink({ ctx, config, createUserMessage })
  for (const option of link.tools) {
    ctx.tools.register(defineTool(option))
  }
}
