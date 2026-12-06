/**
 * Which model answers first for each of the three jobs, as the backend routes
 * them (`ai/router.rs`, H1a):
 *
 * - 讨论: the chosen one, then the rest in list order. Nothing chosen (an older
 *   install) means list order from the top.
 * - 查词和解释: its own choice, then 讨论's route. Empty follows 讨论.
 * - 后台整理: only the chosen one. Unusable here means it does not run here.
 *
 * "Usable" is this device's view: on, set up, and holding a key where one is
 * needed. A model chosen on another device can be unusable here; the page says
 * so rather than pretending the choice is in force.
 */
import { ROLE_SETTING_KEY, type AiRole } from "./ai-roles.ts";

interface RouteProfile {
  id: string;
  priority: number;
}

export interface RoleState<P extends RouteProfile> {
  /** What the setting holds; `""` when nothing is chosen. */
  chosenId: string;
  /** The chosen model when it still exists. */
  chosen: P | undefined;
  /** Whether the choice is in force here (an empty choice always is). */
  usable: boolean;
  /** The model a request goes to first; `undefined` when none would run. */
  first: P | undefined;
}

export function roleRoute<P extends RouteProfile>({
  profiles,
  usable,
  settings,
}: {
  profiles: readonly P[];
  usable: readonly P[];
  settings: Record<string, string | undefined>;
}): Record<AiRole, RoleState<P>> {
  const inOrder = [...usable].sort((left, right) => left.priority - right.priority);
  const find = (id: string) => profiles.find((profile) => profile.id === id);
  const canUse = (id: string) => inOrder.some((profile) => profile.id === id);
  const state = (role: AiRole): Omit<RoleState<P>, "first"> => {
    const chosenId = settings[ROLE_SETTING_KEY[role]] ?? "";
    return { chosenId, chosen: chosenId ? find(chosenId) : undefined, usable: !chosenId || canUse(chosenId) };
  };

  const discussion = state("discussion");
  const discussionFirst = discussion.chosenId && discussion.usable ? discussion.chosen : inOrder[0];
  const lookup = state("lookup");
  const lookupFirst = lookup.chosenId && lookup.usable ? lookup.chosen : discussionFirst;
  const background = state("background");
  const backgroundFirst = background.chosenId && background.usable ? background.chosen : undefined;

  return {
    discussion: { ...discussion, first: discussionFirst },
    lookup: { ...lookup, first: lookupFirst },
    background: { ...background, first: backgroundFirst },
  };
}

/** Whether this device can send a request to a model: on, set up, and holding a key where one is needed. */
export function isUsableHere(
  profile: { enabled: boolean; provider: string; auth_mode: string },
  complete: boolean,
  enabledKeyCount: number,
  keyless: boolean,
): boolean {
  if (!profile.enabled || !complete) return false;
  if (keyless || profile.auth_mode === "oauth") return true;
  return enabledKeyCount > 0;
}
