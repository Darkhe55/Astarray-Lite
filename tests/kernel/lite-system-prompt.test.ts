import { describe, expect, it } from "vitest";

import {
  DEFAULT_LITE_SYSTEM_PROMPT,
  LITE_SYSTEM_PROMPT_VERSION,
} from "../../src/kernel/lite-system-prompt.js";

describe("Lite 统一系统提示词", () => {
  it("包含 L1/L2/L3 三种职责视角与共同规则", () => {
    expect(LITE_SYSTEM_PROMPT_VERSION).toBe("lite-1.1");
    expect(DEFAULT_LITE_SYSTEM_PROMPT).toContain("主 Agent 视角");
    expect(DEFAULT_LITE_SYSTEM_PROMPT).toContain("次级 Agent 视角");
    expect(DEFAULT_LITE_SYSTEM_PROMPT).toContain("三级执行 Agent 视角");
    expect(DEFAULT_LITE_SYSTEM_PROMPT).toContain("共同规则");
    expect(DEFAULT_LITE_SYSTEM_PROMPT).toContain("不提供跨 Agent 委托");
  });

  it("不指示 Lite 调用不存在的委托工具", () => {
    expect(DEFAULT_LITE_SYSTEM_PROMPT).not.toContain("agent.delegate");
  });
});
