import { getSlackUser } from "@/db/models/users";

/**
 * A user's resolved standing, built purely from the D1 registry (the
 * `slack_users` flags). It decides nothing: channel access is the permission. It
 * names the author of a `<turn>`, and scopes what the onboarding concierge
 * reports to a person as theirs.
 */
export interface UserAuthContext {
  slackUserId: string;
  displayName: string | null;
  isPrimaryOwner: boolean;
  /**
   * Whether this user administers the agents — which is to say, whether they are
   * in the admin channel, since that is what sets the flag (immediately on a
   * membership event, and convergently on every reconcile).
   */
  isOrgAdmin: boolean;
}

/**
 * Build a user's auth context purely from the D1 registry — no Slack call on the
 * hot path. An unknown user yields a zero-permission context. This is the only
 * I/O in this module.
 */
export async function buildUserAuthContext(
  slackUserId: string
): Promise<UserAuthContext> {
  const user = await getSlackUser(slackUserId);
  return {
    slackUserId,
    displayName: user?.displayName ?? null,
    isPrimaryOwner: user?.isPrimaryOwner ?? false,
    isOrgAdmin: user?.isOrgAdmin ?? false
  };
}
