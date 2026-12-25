import { resolve, isAbsolute, dirname, join } from 'node:path';

import { loadRuntimeConfig } from '../config.js';
import { compare, hasEvaluationFailure, loadArtifact, runLive, summarize } from './live.js';
import { redactConfiguredError } from '../security/configured-redaction.js';

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: live-eval --live DATASET.jsonl [--output PATH] [--baseline PATH] [--timeout SECONDS] [--review-evidence]\n       live-eval --input ARTIFACT.json [--output PATH] [--baseline PATH]');
    return;
  }
  const live = option(args, '--live');
  const input = option(args, '--input');
  const runtimeConfig = loadRuntimeConfig();
  const projectRoot = runtimeConfig.projectRoot;
  const dataRoot = runtimeConfig.dataRoot;
  const output = option(args, '--output') ?? join(dataRoot, 'evals', 'latest.json');
  const baseline = option(args, '--baseline');
  const resolveProject = (path: string) => isAbsolute(path) ? path : resolve(projectRoot, path);
  const outputPath = resolveProject(output);
  if (baseline && resolveProject(baseline) === outputPath) throw new Error('基线文件与输出文件不能相同');
  const timeout = Number(option(args, '--timeout') ?? '180');
  if (Boolean(live) === Boolean(input)) throw new Error('指定 --live 或 --input 之一');

  const review = args.includes('--review-evidence');
  if (review && !live) throw new Error('复核需要实际观测原文，请与 --live 一起使用');
  const artifact = live ? await runLive(live, outputPath, timeout, review) : await loadArtifact(resolveProject(input!));
  artifact.summary = summarize(artifact.rows);
  delete artifact.comparison;
  if (baseline) {
    const previous = await loadArtifact(resolveProject(baseline));
    if (!previous.model || !previous.dataset_sha256) throw new Error('基线缺少模型或题库标识，无法对比');
    previous.summary = summarize(previous.rows);
    artifact.comparison = compare(artifact, previous);
  }
  {
    const { mkdir, writeFile, rename } = await import('node:fs/promises');
    await mkdir(dirname(outputPath), { recursive: true });
    const temporary = `${outputPath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, outputPath);
  }
  const paired = artifact.comparison?.paired;
  console.log(JSON.stringify(paired ? { ...artifact.summary, paired } : artifact.summary, null, 2));
  if (hasEvaluationFailure(artifact) || paired?.lost_assessment_turns) process.exitCode = 1;
}

main().catch(async (error) => {
  try {
    console.error(await redactConfiguredError(loadRuntimeConfig().modelConfigFile, error));
  } catch {
    console.error(error instanceof Error ? error.message : 'evaluation failed');
  }
  process.exitCode = 1;
});
