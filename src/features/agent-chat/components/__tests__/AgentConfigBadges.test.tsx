// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentConfigBadges, uniqueNames } from "../AgentConfigBadges";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("AgentConfigBadges", () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
  });

  it("shows non-empty badges with their counts and opens the tab on double-click", async () => {
    const onOpen = vi.fn();
    await act(async () =>
      root.render(
        <AgentConfigBadges
          badges={[
            { key: "mcp", label: "MCP", items: ["docs", "web"] },
            { key: "skills", label: "Skills", items: [] },
          ]}
          onOpen={onOpen}
        />,
      ),
    );
    const items = container.querySelectorAll(".oc-config-badges__item");
    expect(items).toHaveLength(1);
    expect(items[0].querySelector(".oc-config-badges__count")?.textContent).toBe("2");
    expect(container.textContent).not.toContain("Skills");
    await act(async () => {
      items[0].dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(onOpen).toHaveBeenCalledWith("mcp");
  });

  it("renders nothing when every badge is empty", async () => {
    await act(async () => root.render(<AgentConfigBadges badges={[{ key: "mcp", label: "MCP", items: [] }]} onOpen={() => {}} />));
    expect(container.innerHTML).toBe("");
  });

  it("de-duplicates names and drops empty ones", () => {
    expect(uniqueNames(["a", "b", "a", ""])).toEqual(["a", "b"]);
  });
});
