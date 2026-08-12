import type {
  AssetApplicability,
  AssetMechanismSignature,
  ExecutableAssetPlaybook,
} from "./types.js";

export const MECHANISM_FAMILY_TAXONOMY = [
  "api_contract",
  "async_concurrency",
  "build_packaging",
  "cache_lifecycle",
  "compatibility_versioning",
  "configuration_environment",
  "data_shape_type",
  "dependency_management",
  "documentation_contract",
  "error_handling",
  "numerical_correctness",
  "observability",
  "performance_efficiency",
  "resource_lifecycle",
  "retry_resilience",
  "security_permission",
  "serialization_parsing",
  "state_consistency",
  "test_validation",
  "user_interface",
  "other",
] as const;

const MECHANISM_FAMILY_SET = new Set<string>(MECHANISM_FAMILY_TAXONOMY);

/** Maps free-form legacy labels into a stable, deliberately broad clustering bucket. */
export function mechanismFamilyBucket(family: string | undefined): string {
  if (!family) return "other";
  if (MECHANISM_FAMILY_SET.has(family)) return family;
  if (/cache|stale|invalidate/.test(family)) return "cache_lifecycle";
  if (/async|concurr|race|signal|thread|worker/.test(family)) return "async_concurrency";
  if (/serial|deserial|parse|decoder|regex/.test(family)) return "serialization_parsing";
  if (/build|package|install|include|suffix/.test(family)) return "build_packaging";
  if (/depend|version|compat|fallback/.test(family)) return "compatibility_versioning";
  if (/config|environment|env|flag/.test(family)) return "configuration_environment";
  if (/shape|type|tensor|array|dict/.test(family)) return "data_shape_type";
  if (/retry|fetch|network|transport/.test(family)) return "retry_resilience";
  if (/error|exception|valueerror/.test(family)) return "error_handling";
  if (/test|validation|regression/.test(family)) return "test_validation";
  if (/doc|rst|description/.test(family)) return "documentation_contract";
  if (/api|contract|export|signature/.test(family)) return "api_contract";
  if (/security|permission|acl|ssl|ocsp|x509/.test(family)) return "security_permission";
  if (/numeric|round|loss|metric|score|gradient|nonzero/.test(family)) return "numerical_correctness";
  if (/state|reload|save|clear|update/.test(family)) return "state_consistency";
  if (/resource|lifecycle|finish|close/.test(family)) return "resource_lifecycle";
  if (/monitor|log|observ/.test(family)) return "observability";
  if (/ui|widget|layout|output|print/.test(family)) return "user_interface";
  return "other";
}

function cleanText(value: unknown, maxChars = 900): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function joined(values: string[] | undefined, maxItems = 4): string {
  return (values ?? []).slice(0, maxItems).map((value) => cleanText(value, 320)).filter(Boolean).join("; ");
}

export function normalizeMechanismSignature(value: unknown): AssetMechanismSignature | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const signature: AssetMechanismSignature = {
    family: cleanText(raw.family ?? raw.mechanism_family, 80)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || undefined,
    trigger: cleanText(raw.trigger ?? raw.symptom),
    rootCause: cleanText(raw.root_cause ?? raw.rootCause ?? raw.cause),
    action: cleanText(raw.action),
    validation: cleanText(raw.validation),
    boundary: cleanText(raw.boundary ?? raw.applicability_boundary) || undefined,
    novelty: cleanText(raw.novelty ?? raw.non_obvious_fact) || undefined,
  };
  return signature.trigger && signature.rootCause && signature.action && signature.validation
    ? signature
    : undefined;
}

/** Safe fallback for legacy assets. It is useful for backfill prompts but is not promotion evidence by itself. */
export function fallbackMechanismSignature(input: {
  claim: string;
  applicability?: AssetApplicability;
  playbook?: ExecutableAssetPlaybook;
  risks?: string[];
}): AssetMechanismSignature {
  const trigger = joined(input.playbook?.symptoms) || cleanText(input.claim);
  const action = joined(input.playbook?.steps) || cleanText(input.claim);
  const validation = joined(input.playbook?.tests) || "Verify the expected behavior and relevant regressions.";
  const boundary = [
    joined(input.applicability?.prerequisites),
    joined(input.risks ?? input.applicability?.risks),
  ].filter(Boolean).join("; ");
  return {
    family: "other",
    trigger,
    rootCause: cleanText(input.claim),
    action,
    validation,
    boundary: boundary || undefined,
  };
}

export function renderMechanismSignature(signature?: AssetMechanismSignature): string {
  if (!signature) return "";
  return [
    signature.family ? `Family: ${signature.family}` : "",
    `Trigger: ${signature.trigger}`,
    `Root cause: ${signature.rootCause}`,
    `Action: ${signature.action}`,
    `Validation: ${signature.validation}`,
    signature.boundary ? `Boundary: ${signature.boundary}` : "",
    signature.novelty ? `Novelty: ${signature.novelty}` : "",
  ].filter(Boolean).join("\n");
}

export function mechanismQualityReasons(signature?: AssetMechanismSignature): string[] {
  if (!signature) return ["missing_mechanism_signature"];
  const reasons: string[] = [];
  if (signature.trigger.length < 16) reasons.push("mechanism_trigger_too_vague");
  if (signature.rootCause.length < 16) reasons.push("mechanism_root_cause_too_vague");
  if (signature.action.length < 16) reasons.push("mechanism_action_too_vague");
  if (signature.validation.length < 16) reasons.push("mechanism_validation_too_vague");
  return reasons;
}
