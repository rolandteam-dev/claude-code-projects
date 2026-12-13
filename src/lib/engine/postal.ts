/**
 * CAN-SPAM postal address for any engine that sends commercial mail.
 *
 * Reads HOMEOWNER_POSTAL_ADDRESS, then the shared POSTAL_ADDRESS. There is no
 * street-address fallback: an empty result means "do not send".
 */
export function readPostalAddress(env: NodeJS.ProcessEnv = process.env): string {
  return (env.HOMEOWNER_POSTAL_ADDRESS ?? "").trim() || (env.POSTAL_ADDRESS ?? "").trim();
}
