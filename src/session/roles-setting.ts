/** The /roles setting: a chat's roles (session/roles.ts) from what a person typed or a window chose. Pure. */
import { parseRoles, ROLE_IDS, ROLES, type RoleId } from './roles.js';

const known = (word: string): RoleId => {
  const id = word.trim().toLowerCase();
  if (!(ROLE_IDS as readonly string[]).includes(id)) throw new Error(`No role "${word.trim()}". Roles: ${ROLE_IDS.join(', ')}; or none.`);
  return id as RoleId;
};

/** `none`/`off` clears; `a,b` (or `a b`) is exactly those; `+a` adds and `-a` takes away, keeping the rest. */
export function applyRolesArgument(current: unknown, argument: string): RoleId[] {
  const words = argument.split(/[\s,]+/).filter(Boolean);
  if (!words.length) return parseRoles(current);
  if (words.length === 1 && /^(none|off|clear)$/i.test(words[0]!)) return [];
  if (words.every((word) => /^[+-]/.test(word))) {
    const roles = new Set(parseRoles(current));
    for (const word of words) { const id = known(word.slice(1)); if (word.startsWith('+')) roles.add(id); else roles.delete(id); }
    return parseRoles([...roles]);
  }
  return parseRoles(words.map(known));
}

/** Turn one known role on or off without changing any other roles. */
export function setRoleEnabled(current: unknown, role: RoleId, enabled: boolean): RoleId[] {
  const roles = new Set(parseRoles(current));
  if (enabled) roles.add(role); else roles.delete(role);
  return parseRoles([...roles]);
}

/** The roles a chat holds, and the ones there are, as one line each. */
export function rolesText(current: unknown): string {
  const held = parseRoles(current);
  const now = held.length ? `Roles: ${held.map((id) => ROLES[id].label).join(', ')}` : 'Roles: none (a regular chat)';
  return [now, ...ROLE_IDS.map((id) => `  ${held.includes(id) ? '●' : '○'} ${id} — ${ROLES[id].summary}`), '/role toggles Orchestrator on or off; /roles <role>[,<role>] sets roles; none clears them.'].join('\n');
}
