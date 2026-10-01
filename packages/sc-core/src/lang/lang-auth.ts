import type { DecodedMessage } from '../osc/types.js'
import type { OscSender } from '../osc/udp.js'

/**
 * Authentication for sclang→Node OSC. Node's socket is reachable by any local
 * process, so a reply only counts as sclang's when it comes from loopback,
 * from the port sclang actually bound, and carries this boot's token as its
 * first argument (bootstrap.ts sends it on every /usyn/* reply).
 *
 * sclang does not always bind the -u port it was given: if that port is taken
 * it silently binds the next free one of the following 9 (SC_ComPort.cpp,
 * portsToCheck = 10; see docs/research/sc-reply-facts.md, fact 1). So the port
 * is learned from the first token-verified /usyn/ready and enforced exactly
 * from then on; before that, nothing but /usyn/ready is accepted.
 *
 * scsynth's replies (/status.reply, /done, /usyn/meter, …) are not sclang's:
 * ScServer accepts those from the scsynth port only.
 */

export interface LangPeer {
  /** This boot's token (rotated on every boot), sent first on every reply. */
  readonly token: string
  /** The port sclang was told to bind (-u). */
  readonly requestedPort: number
  /** The port sclang proved it holds, learned from its token-verified /usyn/ready; null until then. */
  readonly langPort: number | null
}

/** sclang tries its -u port and then the 9 after it. */
export const LANG_PORT_FALLBACK_SPAN = 10

const LOOPBACK = '127.0.0.1'

export function acceptLangMessage(msg: DecodedMessage, from: OscSender, peer: LangPeer): boolean {
  if (!msg.address.startsWith('/usyn/')) return false
  if (from.address !== LOOPBACK) return false
  const first = msg.args[0]
  if (first?.type !== 's' || first.value !== peer.token) return false
  if (peer.langPort !== null) return from.port === peer.langPort
  return (
    msg.address === '/usyn/ready' &&
    from.port >= peer.requestedPort &&
    from.port < peer.requestedPort + LANG_PORT_FALLBACK_SPAN
  )
}
