/**
 * 评测数据集 schema/加载的单一事实源在 runtime/src/eval-lab/dataset.ts
 * （runtime tsc 有 rootDir，跨包 import 会 TS6059；eval→runtime 方向既有且 eval noEmit，故下沉）。
 * 本文件纯 re-export，eval 侧 API 不变。
 */
export {
  EvalCaseSchema,
  VERDICT_TERMS,
  loadEvalDatasetDir,
  parseEvalDataset,
  resolveEvalCases,
} from '../../runtime/src/eval-lab/dataset.js';

export type { EvalCase, ParseEvalDatasetResult } from '../../runtime/src/eval-lab/dataset.js';
