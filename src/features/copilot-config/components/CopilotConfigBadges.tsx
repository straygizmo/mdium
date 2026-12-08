import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useCopilotConfigStore } from "@/stores/copilot-config-store";
import { useUiStore } from "@/stores/ui-store";
import type { CopilotSettingsTab } from "@/shared/types";
import { AgentConfigBadges, uniqueNames } from "@/features/agent-chat/components/AgentConfigBadges";

/** Badges are informational: a config that fails to load just leaves its badge empty. */
const ignoreLoadError = () => {};

/** MCP / skills badges for the Copilot chat (global + project, enabled MCP servers and skills only). */
export function CopilotConfigBadges({ folder }: { folder: string }) {
  const { t } = useTranslation("copilot-config");
  const globalMcp = useCopilotConfigStore((s) => s.globalMcpServers);
  const projectMcp = useCopilotConfigStore((s) => s.projectMcpServers);
  const globalSkills = useCopilotConfigStore((s) => s.globalSkills);
  const projectSkills = useCopilotConfigStore((s) => s.projectSkills);
  const setTopTab = useUiStore((s) => s.setCopilotTopTab);
  const setSettingsTab = useUiStore((s) => s.setCopilotSettingsTab);

  useEffect(() => {
    const s = useCopilotConfigStore.getState();
    s.loadGlobalMcp().catch(ignoreLoadError);
    s.loadGlobalSkills().catch(ignoreLoadError);
  }, []);

  useEffect(() => {
    const s = useCopilotConfigStore.getState();
    s.loadProjectMcp(folder).catch(ignoreLoadError);
    s.loadProjectSkills(folder).catch(ignoreLoadError);
  }, [folder]);

  return (
    <AgentConfigBadges<CopilotSettingsTab>
      badges={[
        { key: "mcp", label: t("tabMcp"), items: uniqueNames([...globalMcp, ...projectMcp].filter((m) => m.enabled).map((m) => m.name)) },
        { key: "skills", label: t("tabSkills"), items: uniqueNames([...globalSkills, ...projectSkills].filter((s) => s.enabled).map((s) => s.name || s.dirName)) },
      ]}
      onOpen={(tab) => {
        setTopTab("settings");
        setSettingsTab(tab);
      }}
    />
  );
}
