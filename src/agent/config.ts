// Shape of agents.config. Everything is optional so a new agent works with '{}'.
export interface AgentConfig {
  /** Name the agent uses with everyone, e.g. "Kira". */
  persona_name?: string;
  /** Different name per role of the person texting, e.g. { "owner": "Le Chi Assistant" }. */
  persona_by_role?: Record<string, string>;
  /** Who this agent is, in a few sentences: temperament, how it talks, what it cares about. */
  personality?: string;
  /** Free-text tone guidance, e.g. "warm, brief, no exclamation marks". */
  tone?: string;
  /** Tools this agent may use. Can only narrow the template's tools, never add to them. */
  tools?: string[];
  /** Extra client-specific rules, appended to the template's rules. */
  rules?: string[];
}

export function parseAgentConfig(raw: unknown): AgentConfig {
  if (!raw || typeof raw !== 'object') return {};
  const c = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const byRole: Record<string, string> = {};
  if (c.persona_by_role && typeof c.persona_by_role === 'object') {
    for (const [role, name] of Object.entries(c.persona_by_role as Record<string, unknown>)) {
      const n = str(name);
      if (n) byRole[role] = n;
    }
  }
  return {
    persona_name: str(c.persona_name),
    persona_by_role: Object.keys(byRole).length ? byRole : undefined,
    personality: str(c.personality),
    tone: str(c.tone),
    tools: Array.isArray(c.tools) ? c.tools.map(str).filter((t): t is string => !!t) : undefined,
    rules: Array.isArray(c.rules) ? c.rules.map(str).filter((r): r is string => !!r) : undefined,
  };
}

/** The persona a given sender sees: a role-specific name wins over the default name. */
export function personaFor(config: AgentConfig, roles: string[], fallback: string): string {
  for (const role of roles) {
    const name = config.persona_by_role?.[role];
    if (name) return name;
  }
  return config.persona_name ?? fallback;
}
