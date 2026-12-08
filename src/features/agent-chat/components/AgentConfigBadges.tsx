export interface AgentConfigBadge<K extends string> {
  key: K;
  label: string;
  /** Names shown in the hover tooltip; the badge is hidden when empty. */
  items: string[];
}

interface Props<K extends string> {
  badges: AgentConfigBadge<K>[];
  /** Double-click opens the matching settings sub-tab. */
  onOpen: (key: K) => void;
}

/**
 * Status row of count badges (MCP, skills, ...) under the chat toolbar, styled
 * like the opencode chat's config badges. Renders nothing when every badge is empty.
 */
export function AgentConfigBadges<K extends string>({ badges, onOpen }: Props<K>) {
  const active = badges.filter((b) => b.items.length > 0);
  if (active.length === 0) return null;
  return (
    <div className="oc-chat__status">
      <div className="oc-config-badges">
        {active.map((badge) => (
          <span key={badge.key} className="oc-config-badges__item" onDoubleClick={() => onOpen(badge.key)}>
            {badge.label}
            <span className="oc-config-badges__count">{badge.items.length}</span>
            <span className="oc-config-badges__tooltip">
              {badge.items.map((name) => (
                <span key={name} className="oc-config-badges__tooltip-item">{name}</span>
              ))}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}

/** Unique names, in first-seen order. */
export function uniqueNames(names: string[]): string[] {
  return [...new Set(names.filter((n) => n))];
}
