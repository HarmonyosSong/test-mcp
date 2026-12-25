export interface FinalEvidenceClaim {
  text: string;
  evidence_ids: string[];
}

export interface FinalEnvelope {
  hasEnvelope: boolean;
  /** 剥离末尾契约块后的面向用户正文。 */
  displayText: string;
  /** 模型在契约块中声明的“本轮是否发起协查”；未按契约输出时为 undefined。 */
  consultationRequested?: boolean;
  serverClaim?: boolean;
  /** claims[].evidence_ids 与顶层 evidence_ids 的并集（去重，保序）。 */
  evidenceIds: string[];
  claims: FinalEvidenceClaim[];
}

const TAIL_FENCE_RE = /```(diagnosis-meta|json)[ \t]*\r?\n([\s\S]*?)```[ \t]*$/;

function emptyEnvelope(rawText: string): FinalEnvelope {
  return { hasEnvelope: false, displayText: rawText, evidenceIds: [], claims: [] };
}

export function parseFinalEnvelope(rawText: string): FinalEnvelope {
  const trimmedEnd = rawText.trimEnd();
  const match = TAIL_FENCE_RE.exec(trimmedEnd);
  if (!match) return emptyEnvelope(rawText);
  const body = match[2]!.trim();
  if (match[1] === "json" && !/"(?:consultation_requested|evidence_ids|claims)"\s*:/.test(body)) {
    return emptyEnvelope(rawText);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return emptyEnvelope(rawText);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyEnvelope(rawText);
  const record = parsed as Record<string, unknown>;
  if (match[1] === "json" && !("consultation_requested" in record) && !("evidence_ids" in record) && !("claims" in record)) {
    return emptyEnvelope(rawText);
  }

  const displayText = trimmedEnd.slice(0, match.index).trimEnd();
  const consultationRequested = typeof record.consultation_requested === "boolean"
    ? record.consultation_requested
    : undefined;
  const serverClaim = typeof record.server_claim === "boolean" ? record.server_claim : undefined;
  const claims: FinalEvidenceClaim[] = [];
  if (Array.isArray(record.claims)) {
    for (const item of record.claims.slice(0, 40)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      const ids = Array.isArray(row.evidence_ids)
        ? [...new Set(row.evidence_ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()))]
        : [];
      const text = typeof row.text === "string" ? row.text.trim().slice(0, 300) : "";
      if (text || ids.length) claims.push({ text, evidence_ids: ids });
    }
  }
  const idSet = new Set<string>();
  for (const claim of claims) for (const id of claim.evidence_ids) idSet.add(id);
  if (Array.isArray(record.evidence_ids)) {
    for (const item of record.evidence_ids) {
      if (typeof item === "string" && item.trim()) idSet.add(item.trim());
    }
  }
  return {
    hasEnvelope: true,
    displayText,
    ...(consultationRequested !== undefined ? { consultationRequested } : {}),
    ...(serverClaim !== undefined ? { serverClaim } : {}),
    evidenceIds: [...idSet],
    claims,
  };
}
