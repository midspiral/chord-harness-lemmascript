/**
 * Proof-Carrying Budget-Bounded Prompt-Section Packer (`chord-lemmascript/witness`)
 *
 * Demonstrates a genuinely nontrivial custom Contribution Space admitted through
 * `chord-lemmascript/witness` against Chord's unmodified `HostObligation_SwapInvariant`:
 *
 *   1. `GREEDY_INSERTION_PACKER` (NEGATIVE): packs sections in raw installation order up to
 *      the token budget -> REJECTED by Dafny because when two sections overflow the budget,
 *      `[A, B]` packs `A` while `[B, A]` packs `B`.
 *   2. `PRIORITY_BUDGET_PACKER` (POSITIVE): computes permutation-invariant `minBudget`, sorts
 *      by `(priority DESC, tieRank ASC)`, greedily packs within budget (proving `sumTokens <= budget`),
 *      and returns each section's exact 0-based packed slot index (or `-1` if dropped).
 *      VERIFIED by LemmaScript + Dafny and executed live inside `ChordHarness`!
 */

import type { ContributionSpace } from "chord-lemmascript";
import {
  admitVerifiedSpace,
  type SpaceVerifyOptions,
  type SpaceVerifyResult,
  type SpaceWitnessCandidate,
  type VerifiedSpaceView,
} from "chord-lemmascript/witness";

export interface PromptSectionContribution {
  readonly sectionId: number;
  readonly title: string;
  readonly content: string;
  readonly tokens: number;
  readonly budget: number;
}

export interface KernelPromptEntry {
  readonly sectionId: number;
  readonly priority: number;
  readonly tieRank: number;
  readonly tokens: number;
  readonly budget: number;
}

// -------------------------------------------------------------------------
// 1. NEGATIVE CANDIDATE: Greedy packing in raw insertion order
// -------------------------------------------------------------------------
export const GREEDY_INSERTION_PACKER: SpaceWitnessCandidate = {
  id: "greedy-insertion-prompt-packer",
  sourceTs: `export interface SpaceEntry {
  sectionId: number;
  priority: number;
  tieRank: number;
  tokens: number;
  budget: number;
}

export function distinctEntries(a: SpaceEntry, b: SpaceEntry): boolean {
  //@ verify
  return a.tieRank !== b.tieRank;
}

export function clampNonNeg(n: number): number {
  //@ verify
  return n < 0 ? 0 : n;
}

export function minBudget(entries: SpaceEntry[]): number {
  //@ verify
  //@ decreases entries.length
  if (entries.length === 0) return 0;
  const h = clampNonNeg(entries[0].budget);
  if (entries.length === 1) return h;
  const r = minBudget(entries.slice(1));
  return h <= r ? h : r;
}

export function packRaw(entries: SpaceEntry[], budgetRem: number): SpaceEntry[] {
  //@ verify
  //@ decreases entries.length
  if (entries.length === 0) return [];
  const h = entries[0];
  if (h.tokens >= 0 && h.tokens <= budgetRem) {
    return [h, ...packRaw(entries.slice(1), budgetRem - h.tokens)];
  }
  return packRaw(entries.slice(1), budgetRem);
}

export function indexOfSection(packed: SpaceEntry[], targetId: number, idx: number): number {
  //@ verify
  //@ decreases packed.length
  if (packed.length === 0) return -1;
  if (packed[0].sectionId === targetId) return idx;
  return indexOfSection(packed.slice(1), targetId, idx + 1);
}

export function observe(entries: SpaceEntry[], query: number): number {
  //@ verify
  const packed = packRaw(entries, minBudget(entries));
  return indexOfSection(packed, query, 0);
}
`,
  proofDfy: `lemma Prove_SwapInvariant(prefix: seq<SpaceEntry>, a: SpaceEntry, b: SpaceEntry, suffix: seq<SpaceEntry>, query: int)
  requires distinctEntries(a, b)
  ensures observe(prefix + [a, b] + suffix, query) == observe(prefix + [b, a] + suffix, query)
{
  // Unprovable: when a.tokens == 60, b.tokens == 60, budget == 80,
  // packRaw([a, b], 80) keeps only [a] while packRaw([b, a], 80) keeps only [b]!
}
`,
};

// -------------------------------------------------------------------------
// 2. POSITIVE CANDIDATE: Priority-sorted budget-bounded prompt packer
// -------------------------------------------------------------------------
export const PRIORITY_BUDGET_PACKER: SpaceWitnessCandidate = {
  id: "priority-budget-prompt-packer",
  sourceTs: `export interface SpaceEntry {
  sectionId: number;
  priority: number;
  tieRank: number;
  tokens: number;
  budget: number;
}

export function distinctEntries(a: SpaceEntry, b: SpaceEntry): boolean {
  //@ verify
  return a.tieRank !== b.tieRank;
}

export function clampNonNeg(n: number): number {
  //@ verify
  return n < 0 ? 0 : n;
}

export function minBudget(entries: SpaceEntry[]): number {
  //@ verify
  //@ decreases entries.length
  if (entries.length === 0) return 0;
  const h = clampNonNeg(entries[0].budget);
  if (entries.length === 1) return h;
  const r = minBudget(entries.slice(1));
  return h <= r ? h : r;
}

export function sectionBefore(a: SpaceEntry, b: SpaceEntry): boolean {
  //@ verify
  return a.priority > b.priority || (a.priority === b.priority && a.tieRank < b.tieRank);
}

export function insertSectionSorted(sorted: SpaceEntry[], e: SpaceEntry): SpaceEntry[] {
  //@ verify
  //@ decreases sorted.length
  if (sorted.length === 0) return [e];
  const h = sorted[0];
  if (sectionBefore(e, h)) {
    return [e, ...sorted];
  }
  return [h, ...insertSectionSorted(sorted.slice(1), e)];
}

export function sortSections(entries: SpaceEntry[]): SpaceEntry[] {
  //@ verify
  //@ decreases entries.length
  if (entries.length === 0) return [];
  return insertSectionSorted(sortSections(entries.slice(1)), entries[0]);
}

export function packWithinBudget(sorted: SpaceEntry[], budgetRem: number): SpaceEntry[] {
  //@ verify
  //@ decreases sorted.length
  if (sorted.length === 0) return [];
  const h = sorted[0];
  if (h.tokens >= 0 && h.tokens <= budgetRem) {
    return [h, ...packWithinBudget(sorted.slice(1), budgetRem - h.tokens)];
  }
  return packWithinBudget(sorted.slice(1), budgetRem);
}

export function indexOfSection(packed: SpaceEntry[], targetId: number, idx: number): number {
  //@ verify
  //@ decreases packed.length
  if (packed.length === 0) return -1;
  if (packed[0].sectionId === targetId) return idx;
  return indexOfSection(packed.slice(1), targetId, idx + 1);
}

export function observe(entries: SpaceEntry[], query: number): number {
  //@ verify
  const budget = minBudget(entries);
  const sorted = sortSections(entries);
  const packed = packWithinBudget(sorted, budget);
  return indexOfSection(packed, query, 0);
}
`,
  proofDfy: `function sumTokens(xs: seq<SpaceEntry>): int
  decreases |xs|
{
  if |xs| == 0 then 0 else xs[0].tokens + sumTokens(xs[1..])
}

lemma Lemma_PackWithinBudget_RespectsCap(xs: seq<SpaceEntry>, budgetRem: int)
  requires budgetRem >= 0
  ensures sumTokens(packWithinBudget(xs, budgetRem)) <= budgetRem
  decreases |xs|
{
  if |xs| > 0 {
    var h := xs[0];
    if h.tokens >= 0 && h.tokens <= budgetRem {
      Lemma_PackWithinBudget_RespectsCap(xs[1..], budgetRem - h.tokens);
      var rest := packWithinBudget(xs[1..], budgetRem - h.tokens);
      assert ([h] + rest)[0] == h && ([h] + rest)[1..] == rest;
    } else {
      Lemma_PackWithinBudget_RespectsCap(xs[1..], budgetRem);
    }
  }
}

lemma Lemma_MinBudget_Cons(a: SpaceEntry, rest: seq<SpaceEntry>)
  requires |rest| > 0
  ensures minBudget([a] + rest) ==
    (var ha := clampNonNeg(a.budget); var r := minBudget(rest); if ha <= r then ha else r)
{
  assert ([a] + rest)[0] == a && ([a] + rest)[1..] == rest;
}

lemma Lemma_MinBudget_Swap(prefix: seq<SpaceEntry>, a: SpaceEntry, b: SpaceEntry, suffix: seq<SpaceEntry>)
  ensures minBudget(prefix + [a, b] + suffix) == minBudget(prefix + [b, a] + suffix)
  decreases |prefix|
{
  if |prefix| == 0 {
    assert prefix + [a, b] + suffix == [a] + ([b] + suffix);
    assert prefix + [b, a] + suffix == [b] + ([a] + suffix);
    Lemma_MinBudget_Cons(a, [b] + suffix);
    Lemma_MinBudget_Cons(b, [a] + suffix);
    if |suffix| == 0 {
      assert [b] + suffix == [b] && [a] + suffix == [a];
    } else {
      Lemma_MinBudget_Cons(b, suffix);
      Lemma_MinBudget_Cons(a, suffix);
    }
  } else {
    var h := prefix[0];
    assert prefix + [a, b] + suffix == [h] + (prefix[1..] + [a, b] + suffix);
    assert prefix + [b, a] + suffix == [h] + (prefix[1..] + [b, a] + suffix);
    Lemma_MinBudget_Cons(h, prefix[1..] + [a, b] + suffix);
    Lemma_MinBudget_Cons(h, prefix[1..] + [b, a] + suffix);
    Lemma_MinBudget_Swap(prefix[1..], a, b, suffix);
  }
}

lemma Lemma_InsertSection_Comm(xs: seq<SpaceEntry>, a: SpaceEntry, b: SpaceEntry)
  requires a.tieRank != b.tieRank || a == b
  ensures insertSectionSorted(insertSectionSorted(xs, b), a) == insertSectionSorted(insertSectionSorted(xs, a), b)
  decreases |xs|
{
  if |xs| > 0 {
    Lemma_InsertSection_Comm(xs[1..], a, b);
  }
}

lemma Lemma_SortSections_Cons(a: SpaceEntry, rest: seq<SpaceEntry>)
  ensures sortSections([a] + rest) == insertSectionSorted(sortSections(rest), a)
{
  assert ([a] + rest)[0] == a && ([a] + rest)[1..] == rest;
}

lemma Lemma_SortSections_Swap(prefix: seq<SpaceEntry>, a: SpaceEntry, b: SpaceEntry, suffix: seq<SpaceEntry>)
  requires distinctEntries(a, b)
  ensures sortSections(prefix + [a, b] + suffix) == sortSections(prefix + [b, a] + suffix)
  decreases |prefix|
{
  if |prefix| == 0 {
    assert prefix + [a, b] + suffix == [a] + ([b] + suffix);
    assert prefix + [b, a] + suffix == [b] + ([a] + suffix);
    Lemma_SortSections_Cons(a, [b] + suffix);
    Lemma_SortSections_Cons(b, suffix);
    Lemma_SortSections_Cons(b, [a] + suffix);
    Lemma_SortSections_Cons(a, suffix);
    Lemma_InsertSection_Comm(sortSections(suffix), a, b);
  } else {
    var h := prefix[0];
    assert prefix + [a, b] + suffix == [h] + (prefix[1..] + [a, b] + suffix);
    assert prefix + [b, a] + suffix == [h] + (prefix[1..] + [b, a] + suffix);
    Lemma_SortSections_Cons(h, prefix[1..] + [a, b] + suffix);
    Lemma_SortSections_Cons(h, prefix[1..] + [b, a] + suffix);
    Lemma_SortSections_Swap(prefix[1..], a, b, suffix);
  }
}

lemma Lemma_MinBudget_NonNeg(xs: seq<SpaceEntry>)
  ensures minBudget(xs) >= 0
  decreases |xs|
{
  if |xs| > 1 {
    Lemma_MinBudget_NonNeg(xs[1..]);
  }
}

lemma Prove_SwapInvariant(prefix: seq<SpaceEntry>, a: SpaceEntry, b: SpaceEntry, suffix: seq<SpaceEntry>, query: int)
  requires distinctEntries(a, b)
  ensures observe(prefix + [a, b] + suffix, query) == observe(prefix + [b, a] + suffix, query)
{
  Lemma_MinBudget_Swap(prefix, a, b, suffix);
  Lemma_SortSections_Swap(prefix, a, b, suffix);
  Lemma_MinBudget_NonNeg(prefix + [a, b] + suffix);
  Lemma_PackWithinBudget_RespectsCap(
    sortSections(prefix + [a, b] + suffix),
    minBudget(prefix + [a, b] + suffix)
  );
}
`,
};

/**
 * Admit the budget-bounded prompt packer space through `chord-lemmascript/witness`
 * (running real LemmaScript `lsc gen-check` + `dafny verify --verify-included-files`).
 */
export async function admitPromptPackerSpace(
  candidate: SpaceWitnessCandidate = PRIORITY_BUDGET_PACKER,
  spaceId = "harness:verified-prompt-budget",
  verifyOptions?: SpaceVerifyOptions,
): Promise<
  | {
      readonly ok: true;
      readonly result: SpaceVerifyResult;
      readonly space: ContributionSpace<PromptSectionContribution, VerifiedSpaceView>;
    }
  | { readonly ok: false; readonly result: SpaceVerifyResult }
> {
  return admitVerifiedSpace<PromptSectionContribution, KernelPromptEntry>({
    spaceId,
    candidate,
    toEntry: (entry, tieRank) => ({
      sectionId: entry.payload.sectionId,
      priority: entry.priority,
      tieRank,
      tokens: entry.payload.tokens,
      budget: entry.payload.budget,
    }),
    verifyOptions,
  });
}

/**
 * Pure reference execution of `PRIORITY_BUDGET_PACKER` used when the caller does not
 * request live Dafny witness compilation on every unit test boot.
 */
export function packPromptSectionsDeterministic(
  sections: readonly { readonly priority: number; readonly moduleId: string; readonly payload: PromptSectionContribution }[],
): readonly PromptSectionContribution[] {
  if (sections.length === 0) return [];
  const budget = Math.min(...sections.map((s) => Math.max(0, s.payload.budget)));
  const counts = new Map<string, number>();
  const tagged = sections.map((s) => {
    const localIdx = counts.get(s.moduleId) ?? 0;
    counts.set(s.moduleId, localIdx + 1);
    return { ...s, localIdx };
  });
  // Assign canonical tieRank by (moduleId ASC, localIdx ASC)
  const rankOrder = [...tagged].sort((a, b) =>
    a.moduleId !== b.moduleId ? (a.moduleId < b.moduleId ? -1 : 1) : a.localIdx - b.localIdx,
  );
  const rankMap = new Map(rankOrder.map((x, idx) => [x, idx]));
  const sorted = [...tagged].sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    return rankMap.get(a)! - rankMap.get(b)!;
  });

  let rem = budget;
  const packed: PromptSectionContribution[] = [];
  for (const s of sorted) {
    if (s.payload.tokens >= 0 && s.payload.tokens <= rem) {
      packed.push(s.payload);
      rem -= s.payload.tokens;
    }
  }
  return packed;
}
