import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';

export interface LoadedSkill {
  name: string;
  description: string;
  version: string;
  stage: string;
  modes: string[];
  requiredTools: string[];
  instructions: string;
  source: string;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function parseSkill(source: string, path: string): LoadedSkill {
  if (!source.startsWith('---\n')) throw new Error(`missing YAML frontmatter: ${path}`);
  const end = source.indexOf('\n---', 4);
  if (end < 0) throw new Error(`invalid frontmatter: ${path}`);
  const frontmatter = source.slice(4, end);
  const instructions = source.slice(end + 4).trim();

  let parsed: unknown;
  try {
    parsed = parseYaml(frontmatter);
  } catch (error) {
    throw new Error(`invalid frontmatter: ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`invalid frontmatter: ${path}`);
  }
  const data = parsed as Record<string, unknown>;
  const name = optionalText(data.name);
  const description = optionalText(data.description);
  if (!name || !description) throw new Error(`missing skill name or description: ${path}`);

  const metadata = (data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata))
    ? data.metadata as Record<string, unknown>
    : {};
  const modes = stringList(metadata.modes);

  return {
    name,
    description,
    version: optionalText(metadata.version) ?? '0.1.0',
    stage: optionalText(metadata.stage) ?? 'general',
    modes: modes.length ? modes : ['chat', 'diagnosis'],
    requiredTools: stringList(metadata.required_tools),
    instructions,
    source: path,
  };
}

export class SkillRegistry {
  private readonly skills = new Map<string, LoadedSkill>();

  constructor(private readonly directory: string) {}

  async load(): Promise<void> {
    const entries = await readdir(resolve(this.directory), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(this.directory, entry.name, 'SKILL.md');
      try {
        const skill = parseSkill(await readFile(path, 'utf8'), path);
        this.skills.set(skill.name, skill);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue;
        throw error;
      }
    }
  }

  all(): LoadedSkill[] {
    const stageOrder: Record<string, number> = { intake: 0, locate: 1, investigate: 2, diagnose: 3, general: 4 };
    return [...this.skills.values()].sort((left, right) =>
      (stageOrder[left.stage] ?? 99) - (stageOrder[right.stage] ?? 99) || left.name.localeCompare(right.name));
  }

  available(mode: string, tools: Set<string>): LoadedSkill[] {
    return this.all().filter((skill) => skill.modes.includes(mode) && skill.requiredTools.every((tool) => tools.has(tool)));
  }

  get(name: string): LoadedSkill | undefined {
    return this.skills.get(name);
  }

  summaries() {
    return this.all().map(({ name, description, version, stage }) => ({ name, description, version, stage }));
  }
}
