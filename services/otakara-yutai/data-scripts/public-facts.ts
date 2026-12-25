import { isDeepStrictEqual } from "node:util";
import { parseBenefitChoiceStructure } from "./choice-structure.js";
import { parseBenefitHoldingStructure } from "./holding-structure.js";
import { extractBenefitTierLiterals, parseBenefitRecordTierStructure } from "./record-tier-structure.js";
import { benefitKey } from "./benefit-key.js";
import { qualifyCompanyValue, readingCandidates } from "./amount-reading.js";
import { grantAmountCandidates } from "./estimated-value-guard.js";
import { joinSplitDelivery } from "./grant-amount.js";
import { sourceSummaryConditions } from "./summary-contract.js";
import { parsePublicBenefitFacts, type DisclosureBenefitFacts, type DisclosureBenefitSource, type ListingBenefitFacts, type ValueBasis } from "../src/public-facts.js";
import { compileMusashinoOfficialLiteral } from "./musashino-source.js";
import { compileKawasakiOfficialLiteral, KAWASAKI_OFFICIAL_URL } from "./kawasaki-source.js";
import { compileArclandsOfficialLiteral, ARCLANDS_OFFICIAL_URL } from "./arclands-source.js";

/** 会社が示した額の判定結果。人によって違う額のうちどれかを選んだときだけ `valueBasis` が付く (1つに決まる優待には項目そのものが無い)。 */
export type CompanyValueEvaluation = { value: number | null; reason: string; valueBasis?: readonly ValueBasis[] };

/** モデルを起動せず既存の厳密額面判定を共用する。候補の最大値・合計を採らない。 */
export function evaluateCompanyValue(source: string, context: { minShares: readonly number[]; recordMonths: readonly number[] }): CompanyValueEvaluation {
  const description = joinSplitDelivery(source, context.recordMonths), candidates = grantAmountCandidates(description);
  const judge = (value: number) => ({ value, verdict: qualifyCompanyValue(description, value, context) });
  const verdicts = candidates.map(judge);
  const accepted = [...verdicts, ...readingCandidates(description).map(judge)].flatMap(({ value, verdict }) => verdict.qualified ? [{ value, basis: verdict.basis }] : []);
  if (accepted.length === 1) return { value: accepted[0].value, reason: "qualified_company_per_grant",
    ...(accepted[0].basis.length === 0 ? {} : { valueBasis: accepted[0].basis }) };
  return {
    value: null,
    reason: accepted.length > 1 ? "ambiguous_qualified_amounts" : candidates.length === 0 ? "no_source_yen_amount"
      : [...new Set(verdicts.map(v => v.verdict.qualified ? "qualified_company_per_grant" : v.verdict.code))].join(","),
  };
}

/** 併用の可否。文末・区切りで確定した表記だけ採用する。「併用可能ではない」等を可にしない。 */
function combinationOf(description: string): "allowed" | "not_allowed" | "unverified" {
  const source = description.normalize("NFKC");
  const forbidden = /併用(?:は|が)?(?:不可|できません|できない|禁止)(?=$|[。、,;；)）]|\r?\n)/m.test(source);
  const allowed = /併用(?:は|が)?(?:可|可能|できます|できる)(?=$|[。、,;；)）]|\r?\n)/m.test(source);
  return allowed === forbidden ? "unverified" : forbidden ? "not_allowed" : "allowed";
}

/** 会社の適時開示を読んだ行の公開条件。金額は掲載サイトの行と同じ厳密判定だけで決める。 */
export function buildDisclosureBenefitFacts(input: {
  code: string;
  description: string;
  context: { minShares: readonly number[]; recordMonths: readonly number[] };
  disclosure: Omit<DisclosureBenefitSource, "kind">;
}): DisclosureBenefitFacts {
  const evaluation = evaluateCompanyValue(input.description, input.context);
  const facts = parsePublicBenefitFacts({
    version: 8,
    sourceGroup: benefitKey(input.code, input.description),
    ...sourceSummaryConditions(input.description),
    combination: combinationOf(input.description),
    valueStatus: evaluation.value === null ? "unresolved" : "source_amount_qualified",
    qualifiedAmount: evaluation.value,
    valueReasons: evaluation.reason.split(","),
    ...(evaluation.valueBasis === undefined ? {} : { valueBasis: evaluation.valueBasis }),
    source: { kind: "tdnet_disclosure", ...input.disclosure },
  }, input.code);
  if (facts === null || facts.version !== 8) throw new Error("適時開示の公開条件DTOが不正です");
  return facts;
}

/** 原本保管・照合済みの入力だけを渡す。実受信時計が無い場合はnullを保持する。 */
export function buildPublicBenefitFacts(input: {
  code: string;
  description: string;
  context: { minShares: readonly number[]; recordMonths: readonly number[] };
  fetchedAt: string | null;
  batchFetchedAt: string | null;
  official?: { url: string; verifiedAt: string };
}): ListingBenefitFacts {
  const conditions = sourceSummaryConditions(input.description);
  const evaluation = evaluateCompanyValue(input.description, input.context);
  const holdingStructure = parseBenefitHoldingStructure(input.description);
  const choiceStructure = parseBenefitChoiceStructure(input.description);
  const recordTier = parseBenefitRecordTierStructure(input.description);
  const qualifiedRecordTier = recordTier !== null && (evaluation.value === null ? evaluation.reason === "ambiguous_condition_tiers"
    : evaluation.value === recordTier.ast.tiers[0].listedYen && isDeepStrictEqual(evaluation.valueBasis, [{ kind: "shortest_holding", months: 0 }]));
  const tierLiterals = holdingStructure === null && !qualifiedRecordTier && choiceStructure.status !== "literal_parsed" ? extractBenefitTierLiterals(input.description) : null;
  const initial = compileMusashinoOfficialLiteral(input.description)?.recordDate === "2026-09-30";
  const kawasaki = compileKawasakiOfficialLiteral(input.description);
  const arclands = compileArclandsOfficialLiteral(input.description);
  if (arclands !== null && (input.code !== "9842" || input.official?.url !== ARCLANDS_OFFICIAL_URL ||
      input.context.minShares.length === 0 || input.context.minShares.some(value => value !== arclands.minShares) ||
      input.context.recordMonths.length === 0 || input.context.recordMonths.some(value => value !== 2 && value !== 8) ||
      evaluation.value !== arclands.listedGrantYen)) throw new Error("arclands_source_context_changed");
  if (kawasaki !== null && (input.code !== "3045" || input.official?.url !== KAWASAKI_OFFICIAL_URL ||
      input.context.minShares.length === 0 || input.context.minShares.some(value => value !== kawasaki.minShares) ||
      input.context.recordMonths.length === 0 || input.context.recordMonths.some(value => value !== 2 && value !== 8))) throw new Error("kawasaki_source_context_changed");
  const facts = parsePublicBenefitFacts({
    version: kawasaki !== null ? 7 : initial ? 6 : qualifiedRecordTier ? 4 : holdingStructure !== null ? 3 : tierLiterals !== null ? 5 : 2,
    conditionStructure: kawasaki !== null ? { status: "literal_extracted", rule: "kawasaki-holding-period-transition-v1", sourceSha256: choiceStructure.sourceSha256,
      applicability: "unverified", ast: { beforeHoldingPeriod: "not_stated", fromRecordDate: "2027-02-28", afterHoldingPeriods: ["半年以上", "3年以上"] } } : initial ? { status: "literal_extracted", rule: "initial-event-no-holding-period-v1", sourceSha256: choiceStructure.sourceSha256,
      applicability: "unverified", ast: { recordDate: "2026-09-30", minimumRegistryShares: 200, holdingPeriod: "not_required" } } : qualifiedRecordTier ? recordTier : holdingStructure !== null ? holdingStructure : tierLiterals !== null ? tierLiterals : choiceStructure,
    sourceGroup: benefitKey(input.code, input.description),
    ...conditions,
    // 全3SHAと正規要約が確定した券種だけ。「記載又は記録」は贈答の選択ではない。
    ...(arclands !== null ? { choice: false } : {}),
    ...(initial ? { holding: false, holdingPeriods: [] } : {}),
    combination: combinationOf(input.description),
    valueStatus: evaluation.value === null ? "unresolved" : "source_amount_qualified",
    qualifiedAmount: evaluation.value,
    valueReasons: evaluation.reason.split(","),
    ...(evaluation.valueBasis === undefined ? {} : { valueBasis: evaluation.valueBasis }),
    source: {
      listingUrl: `https://minkabu.jp/stock/${input.code}/yutai`,
      fetchedAt: input.fetchedAt,
      batchFetchedAt: input.batchFetchedAt,
      officialStatus: input.official === undefined ? "not_verified" : "verified",
      officialUrl: input.official === undefined ? null : input.official.url,
      verifiedAt: input.official === undefined ? null : input.official.verifiedAt,
    },
  });
  if (facts === null || facts.version === 8) throw new Error("公開条件DTOが空です");
  return facts;
}
