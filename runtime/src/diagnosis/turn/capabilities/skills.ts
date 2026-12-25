import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { DiagnosisCapability, ToolLike } from "../capability.js";
import type { SkillRegistry } from "../../skills.js";
import type { TurnDeps } from "../deps.js";

export interface SkillsCapabilityOptions {
  skills: SkillRegistry;
  deps: TurnDeps;
  availableSkillNames: Set<string>;
  /** 开启后在每次模型请求的 system 提示中持续注入已加载 Skill 正文；agent 层默认开启（input.skillReinjection !== false）。 */
  reinjectLoadedSkills?: boolean;
}

export class SkillsCapability implements DiagnosisCapability {
  readonly id = "enterprise-skills";
  private readonly options: SkillsCapabilityOptions;

  constructor(options: SkillsCapabilityOptions) {
    this.options = options;
  }

  createLoadSkillTool(): ToolLike {
    const { skills, deps, availableSkillNames } = this.options;
    return createTool({
      id: "load_skill",
      description: "按名称加载当前诊断任务需要的 SKILL.md 正文。",
      inputSchema: z.object({ name: z.string().min(1) }),
      execute: async ({ name }) => {
        const skill = skills.get(name);
        if (!skill || !availableSkillNames.has(name)) {
          return {
            isError: true,
            error: `unknown or unavailable skill: ${name}。它不在当前技能目录中（可能其依赖工具未配置），请基于目录中实际可用的技能继续，不要重复加载。`,
          };
        }
        deps.loadedSkills.add(name);
        return skill.instructions;
      },
    }) as unknown as ToolLike;
  }

  systemSections(_deps: TurnDeps): string[] {
    const { reinjectLoadedSkills, skills, availableSkillNames } = this.options;
    const loaded = this.options.deps.loadedSkills;
    if (!reinjectLoadedSkills || !loaded.size) return [];
    const sections: string[] = [];
    for (const name of loaded) {
      const skill = skills.get(name);
      if (skill && availableSkillNames.has(name)) sections.push(skill.instructions);
    }
    if (!sections.length) return [];
    return [
      "以下 Skill 已在本次运行中成功加载，完整说明持续有效并必须遵守；不要重复调用 load_skill：\n\n" +
      sections.join("\n\n"),
    ];
  }
}
