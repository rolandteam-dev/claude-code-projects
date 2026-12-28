/**
 * From / Reply-To for a HomeAlerts email.
 *
 * The From name is the assigned Follow Up Boss agent. Pond and unassigned
 * contacts fall back to Mike Roland. The mailbox is always on
 * mail.therolandteam.com.
 */
import { ruusterFromAddress, RUUSTER_FALLBACK_FROM_NAME, RUUSTER_FALLBACK_REPLY_TO } from "./brand";

export type AssignedAgent = {
  name: string;
  email: string;
  inPond?: boolean;
};

export type SenderIdentity = {
  fromName: string;
  from: string;
  replyTo: string;
  signatureName: string;
};

function usableEmail(value: string): boolean {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value.trim());
}

export function resolveSender(agent: AssignedAgent | null | undefined, env: NodeJS.ProcessEnv = process.env): SenderIdentity {
  const mailbox = ruusterFromAddress(env);
  const assigned = Boolean(agent && !agent.inPond && agent.name.trim() && usableEmail(agent.email));
  const fromName = assigned ? agent!.name.trim() : RUUSTER_FALLBACK_FROM_NAME;
  const replyTo = assigned ? agent!.email.trim() : RUUSTER_FALLBACK_REPLY_TO;
  return {
    fromName,
    from: `${fromName} <${mailbox}>`,
    replyTo,
    signatureName: fromName,
  };
}
