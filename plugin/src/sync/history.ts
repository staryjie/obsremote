import type { RevisionInfo } from '../remote/api';

/** 修订图查询（纯函数）：在已拉取的修订列表里找共同祖先，作为三方合并的 base。 */

export function findRevision(
  revisions: ReadonlyArray<RevisionInfo>,
  revId: string,
): RevisionInfo | null {
  for (const rev of revisions) {
    if (rev.revId === revId) return rev;
  }
  return null;
}

/** 从 revId 出发沿 parents 求祖先集合与到候选的距离（不含自身则距离从 1 起；含自身距离 0）。 */
function ancestorsOf(
  revisions: ReadonlyArray<RevisionInfo>,
  revId: string,
): { distances: Map<string, number>; selfMissing: boolean } {
  const byId = new Map<string, RevisionInfo>();
  for (const rev of revisions) byId.set(rev.revId, rev);
  const distances = new Map<string, number>();
  distances.set(revId, 0);
  let frontier = [revId];
  let depth = 0;
  while (frontier.length > 0) {
    depth += 1;
    const next: string[] = [];
    for (const id of frontier) {
      const node = byId.get(id);
      if (!node) continue;
      for (const parent of node.parents) {
        if (distances.has(parent)) continue;
        distances.set(parent, depth);
        next.push(parent);
      }
    }
    frontier = next;
    if (depth > 10_000) break;
  }
  return { distances, selfMissing: !byId.has(revId) };
}

export interface ComputeBaseInput {
  /** 所有候选修订 id（非删除 head 的 rev_id + 本地已知 st.rev） */
  candidates: ReadonlyArray<string>;
}

/**
 * 求各候选（远端非删除 head + 本地已知 rev）的最近公共祖先（LCA）。
 * 公共祖先中取「到候选的最大距离最小」者（即最深、离各候选最近的共同点），
 * 距离相同则取距离之和最小者，再按 revId 字典序保证确定性。
 * - 没有任何公共祖先 → null（base 不可用，走降级：本地优先 + 副本）。
 */
export function computeBase(
  revisions: ReadonlyArray<RevisionInfo>,
  candidatesInput: ReadonlyArray<string>,
): string | null {
  const candidates = Array.from(new Set(candidatesInput));
  if (candidates.length === 0) return null;

  const sets = candidates.map((id) => ancestorsOf(revisions, id).distances);
  const common: string[] = [];
  for (const id of sets[0].keys()) {
    if (sets.every((s) => s.has(id))) common.push(id);
  }
  if (common.length === 0) return null;

  let best: { id: string; maxDepth: number; sumDepth: number } | null = null;
  for (const id of common) {
    let maxDepth = 0;
    let sumDepth = 0;
    for (const s of sets) {
      const d = s.get(id) ?? 0;
      if (d > maxDepth) maxDepth = d;
      sumDepth += d;
    }
    if (
      best === null ||
      maxDepth < best.maxDepth ||
      (maxDepth === best.maxDepth && sumDepth < best.sumDepth) ||
      (maxDepth === best.maxDepth && sumDepth === best.sumDepth && id < best.id)
    ) {
      best = { id, maxDepth, sumDepth };
    }
  }
  return best?.id ?? null;
}
