import type { DimensionId, ScoringRules } from '../types';
import { DIMENSIONS } from '../types';

const all = (n: number): Partial<Record<DimensionId, number>> => Object.fromEntries(DIMENSIONS.map((d) => [d.id, n])) as Partial<Record<DimensionId, number>>;

/**
 * Default weights and thresholds. These are untuned starting points: tune them on real modules
 * (see README) and override per project under "scoring" in .adlcforge/config.json.
 */
export const DEFAULT_RULES: ScoringRules = {
  weights: Object.fromEntries(DIMENSIONS.map((d) => [d.id, d.weight])) as Record<DimensionId, number>,
  levelOverall: [20, 40, 60, 75, 90],
  levelMins: [
    {},
    { verification: 40 },
    { verification: 50, documentation: 50, intent: 40 },
    { ...all(60), agent: 70, security: 70 },
    all(75),
  ],
  staleShareCapL3: 0.2,
};

export function mergeRules(over?: Partial<ScoringRules>): ScoringRules {
  if (!over) return DEFAULT_RULES;
  return {
    weights: { ...DEFAULT_RULES.weights, ...(over.weights ?? {}) },
    levelOverall: over.levelOverall ?? DEFAULT_RULES.levelOverall,
    levelMins: over.levelMins ?? DEFAULT_RULES.levelMins,
    staleShareCapL3: over.staleShareCapL3 ?? DEFAULT_RULES.staleShareCapL3,
  };
}

/** What an agent may do at each level. */
export const ACCESS_BY_LEVEL = [
  'Read-only analysis',
  'Read-only analysis',
  'Review required',
  'Story-level changes',
  'Story-level changes, sampled review',
  'Autonomous within guardrails',
];
