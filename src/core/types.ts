export type DimensionId = 'verification' | 'security' | 'legibility' | 'documentation' | 'intent' | 'agent';

export const DIMENSIONS: { id: DimensionId; name: string; weight: number }[] = [
  { id: 'verification', name: 'Verification safety net', weight: 25 },
  { id: 'security', name: 'Security and reliability', weight: 20 },
  { id: 'legibility', name: 'Code legibility', weight: 15 },
  { id: 'documentation', name: 'Functional documentation', weight: 15 },
  { id: 'intent', name: 'Intent and work history', weight: 15 },
  { id: 'agent', name: 'Agent-facing context', weight: 10 },
];

export const LEVEL_NAMES = ['Opaque', 'Discoverable', 'Verifiable', 'Specified', 'Governed', 'Self-sustaining'] as const;

export type Confidence = 'confirmed' | 'likely' | 'unknown';
export type AssumptionStatus = 'open' | 'pending_review' | 'approved' | 'conflict' | 'stale';
export type Criticality = 'high' | 'medium' | 'low';

export interface ModuleConfig {
  name: string;
  /** Path prefixes or simple globs, relative to the workspace root. */
  paths: string[];
  criticality?: Criticality;
  /** Stakeholder roles who can answer questions about this module. */
  stakeholders?: string[];
}

export interface ProjectConfig {
  version: 1;
  projectName: string;
  modules: ModuleConfig[];
  jira?: {
    deployment: 'cloud' | 'datacenter';
    baseUrl: string;
    /** Account email, Jira Cloud only. */
    email?: string;
    projectKeys: string[];
    extraJql?: string;
  };
  sonar?: { baseUrl: string; projectKey: string; branch?: string };
  coverageReports?: string[];
  /** Overrides for weights and thresholds; see scoring/rules.ts. */
  scoring?: Partial<ScoringRules>;
}

export interface ScoringRules {
  weights: Record<DimensionId, number>;
  /** Minimum overall score for levels 1..5. */
  levelOverall: [number, number, number, number, number];
  /** Per-level minimum dimension scores. */
  levelMins: Partial<Record<DimensionId, number>>[];
  staleShareCapL3: number;
}

export interface Evidence {
  kind: 'code' | 'doc' | 'ticket' | 'answer' | 'note';
  ref: string;
  path?: string;
  line?: number;
  /** Hash of the trimmed cited line, used to detect staleness. */
  snippetHash?: string;
  excerpt?: string;
  at?: string;
}

export interface Assumption {
  id: string;
  statement: string;
  confidence: Confidence;
  status: AssumptionStatus;
  module: string;
  owner: string;
  source: string;
  evidence: Evidence[];
  reviewBy: string;
  note?: string;
  /** Optional structured fact, for example module criticality. */
  facet?: { key: 'criticality'; value: Criticality };
  questionId?: string;
  createdAt: string;
  updatedAt: string;
  approvedBy?: string;
  approvedAt?: string;
  /** Commit at which the evidence was last verified. */
  verifiedAtCommit?: string;
}

export interface QuestionOption {
  id: string;
  text: string;
  statement: string;
  confidence: Confidence;
  effects: string[];
  /** If set, the answer is routed to someone else instead of creating a confirmed fact. */
  reroute?: boolean;
  facet?: { key: 'criticality'; value: Criticality };
}

export interface Question {
  id: string;
  module: string;
  role: string;
  kind: 'rule' | 'conflict' | 'criticality' | 'source-of-truth';
  prompt: string;
  evidence: Evidence[];
  options: QuestionOption[];
  status: 'open' | 'answered' | 'rerouted';
  answer?: { optionId: string; detail?: string; answeredBy: string; answeredAt: string };
  assumptionId?: string;
  createdAt: string;
  /** Stable key so regenerating questions does not duplicate them. */
  fingerprint: string;
}

export interface UploadRecord {
  id: string;
  name: string;
  supplier: string;
  modules: string[];
  addedAt: string;
  sha256: string;
  bytes: number;
  chars: number;
  status: 'parsed' | 'unsupported' | 'error';
  error?: string;
  findings: UploadFinding[];
  analysedAt?: string;
}

export interface UploadFinding {
  kind: 'rule' | 'conflict' | 'unexplained';
  module: string;
  text: string;
  confidence: Confidence;
  evidence: Evidence[];
}

export interface VulnCounts { blocker: number; critical: number; major: number; minor: number; info: number }

export interface ModuleInputs {
  ncloc?: number;
  linesToCover?: number;
  uncoveredLines?: number;
  coveragePct?: number;
  duplicationPct?: number;
  codeSmells?: number;
  cognitiveComplexity?: number;
  bugs?: number;
  vulns?: VulnCounts;
  hotspotsToReview?: number;
  hotspotsTotal?: number;
  securityRating?: number;
  reliabilityRating?: number;
  testFiles: number;
  sourceFiles: number;
  jira?: { issues: number; withAcceptanceCriteria: number; withDescription: number; linkedToCommits: number };
  commitsTotal?: number;
  commitsWithIssueKey?: number;
  moduleDocFiles: number;
  /** Counts used by the documentation dimension. */
  uploadedDocs: number;
  /** Policy-like constants found in code (see candidates.ts) that have no documented rule. */
  ruleCandidates?: number;
}

export interface ProjectInputs {
  commit: string;
  syncedAt: string;
  modules: Record<string, ModuleInputs>;
  project: {
    agentsMd: boolean;
    agentsHasCommands: boolean;
    bmadBlock: boolean;
    projectContextFile: boolean;
    sonarGate?: string;
  };
  sources: SourceStatus[];
  /** Module definitions in force at sync time (configured or auto-detected). */
  moduleDefs?: ModuleConfig[];
}

export interface SourceStatus {
  name: 'Code' | 'Functional documents' | 'Jira' | 'Sonar' | 'Coverage report';
  detail: string;
  status: 'Ready' | 'Partial' | 'Missing';
}

export interface DimensionScore { score: number | null; confidence: Confidence; signal: string }

export interface Cap { level: number; reason: string; module?: string }

export interface ModuleAssessment {
  name: string;
  ncloc: number;
  scores: Record<DimensionId, DimensionScore>;
  overall: number;
  rawLevel: number;
  level: number;
  caps: Cap[];
  access: string;
  weakest: DimensionId;
  criticality?: Criticality;
  openQuestions: number;
}

export interface Gap {
  id: string;
  module: string;
  dimension: DimensionId;
  kind: 'stakeholder' | 'engineering' | 'process';
  title: string;
  why: string;
  priority: number;
}

export interface Assessment {
  commit: string;
  assessedAt: string;
  overall: number;
  level: number;
  levelName: string;
  caps: Cap[];
  nextLevelNeeds: string[];
  dims: { id: DimensionId; name: string; weight: number; score: number; signal: string; confidence: Confidence }[];
  modules: ModuleAssessment[];
  gaps: Gap[];
  sources: SourceStatus[];
  sonarGate?: string;
}

export interface AuditEntry { ts: string; actor: string; action: string; detail: Record<string, unknown> }
