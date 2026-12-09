import type { ContactResolver } from '../channels/yach/contacts.js';
import type { EvalCaseListItem } from './types.js';

/** 姓名缺失，或本地登录把 displayName 填成工号时，需要再查通讯录。 */
export function needsOperatorNameResolve(
  importedBy: string | null | undefined,
  importedByName: string | null | undefined,
): boolean {
  const subject = importedBy?.trim();
  if (!subject) return false;
  const name = importedByName?.trim();
  return !name || name === subject;
}

/**
 * 与用量统计同款：用工号走知音楼通讯录补姓名；查不到保持原值。
 * 可选 persist：把解析结果写回库，避免每次列表都打 CLI。
 */
export async function resolveEvalOperatorNames(
  items: EvalCaseListItem[],
  resolver: ContactResolver,
  persist?: (bugId: string, name: string) => Promise<void>,
): Promise<void> {
  const missing = new Set<string>();
  for (const item of items) {
    if (needsOperatorNameResolve(item.imported_by, item.imported_by_name)) {
      missing.add(item.imported_by!.trim());
    }
  }
  if (missing.size === 0) return;

  const names = await resolver.resolveNames([...missing]);
  for (const item of items) {
    if (!needsOperatorNameResolve(item.imported_by, item.imported_by_name)) continue;
    const subject = item.imported_by!.trim();
    const name = names.get(subject);
    if (!name) continue;
    item.imported_by_name = name;
    if (persist) {
      await persist(item.bug_id, name).catch(() => undefined);
    }
  }
}

/** 入库/手动录入时：本地身份 displayName=工号则通讯录反查。 */
export async function resolveOperatorNameForImport(
  input: { subject: string | null; displayName: string | null },
  resolver?: ContactResolver,
): Promise<string | null> {
  const subject = input.subject?.trim() || null;
  let name = input.displayName?.trim() || null;
  if (!subject) return name;
  if (name && name !== subject) return name;
  if (!resolver) return name || subject;
  const names = await resolver.resolveNames([subject]);
  return names.get(subject) || name || subject;
}
