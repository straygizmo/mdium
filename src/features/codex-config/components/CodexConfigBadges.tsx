import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useCodexConfigStore } from "@/stores/codex-config-store";
import { useUiStore } from "@/stores/ui-store";
import type { CodexSettingsTab } from "@/shared/types";
import { AgentConfigBadges, uniqueNames } from "@/features/agent-chat/components/AgentConfigBadges";

/** Badges are informational: a config that fails to load just leaves its badge empty. */
const ignoreLoadError = () => {};

/** MCP / skills badges for the Codex chat (global + project, enabled MCP servers only). */
export function CodexConfigBadges({ folder }: { folder: string }) {
  const { t } = useTranslation("codex-config");
  const globalMcp = useCodexConfigStore((s) => s.globalMcpServers);
  const projectMcp = useCodexConfigStore((s) => s.projectMcpServers);
  const globalSkills = useCodexConfigStore((s) => s.globalSkills);
  const projectSkills = useCodexConfigStore((s) => s.projectSkills);
  const setTopTab = useUiStore((s) => s.setCodexTopTab);
  const setSettingsTab = useUiStore((s) => s.setCodexSettingsTab);

  useEffect(() => {
    const s = useCodexConfigStore.getState();
    s.loadGlobalMcp().catch(ignoreLoadError);
    s.loadGlobalSkills().catch(ignoreLoadError);
  }, []);

  useEffect(() => {
    const s = useCodexConfigStore.getState();
    s.loadProjectMcp(folder).catch(ignoreLoadError);
    s.loadProjectSkills(folder).catch(ignoreLoadError);
  }, [folder]);

  return (
    <AgentConfigBadges<CodexSettingsTab>
      badges={[
        { key: "mcp", label: t("tabMcp"), items: uniqueNames([...globalMcp, ...projectMcp].filter((m) => m.enabled).map((m) => m.name)) },
        { key: "skills", label: t("tabSkills"), items: uniqueNames([...globalSkills, ...projectSkills].map((s) => s.name || s.dirName)) },
      ]}
      onOpen={(tab) => {
        setTopTab("settings");
        setSettingsTab(tab);
      }}
    />
  );
}
