import {validCaseId} from "./case-manifest.js";
import type {ContextCase} from "./context-comparison.js";
import type {Rate} from "./cost.js";
import {documentValue,integer,list,objectFields,requireValue} from "./manifest.js";
import {verificationEvidence} from "./verification.js";

export interface RegressionPolicy {
  version:1;
  minPairs:number;
  maxCostBps:number;
  maxCaseCostBps?:number;
  maxInputBps?:number;
  maxReviewBps?:number;
  caseIds?:string[];
}
export type Violation =
  | {rule:"business"|"case_cost";caseId:string}
  | {rule:"total_cost"|"success_cost"|"input"|"review"};

function parsePolicy(input:unknown):RegressionPolicy {
  const optional=["maxCaseCostBps","maxInputBps","maxReviewBps"] as const;
  const row=objectFields(documentValue(input),["version","minPairs","maxCostBps"],[...optional,"caseIds"]);
  requireValue(row.version===1);
  const policy:RegressionPolicy={version:1,minPairs:integer(row.minPairs,1,500),
    maxCostBps:integer(row.maxCostBps,0,1000000)};
  for (const name of optional) if (name in row) policy[name]=integer(row[name],0,1000000);
  if ("caseIds" in row) {
    const labels=list(row.caseIds,500);
    requireValue(labels.every(validCaseId) && new Set(labels).size===labels.length);
    policy.caseIds=labels;
  }
  return policy;
}

function checkedCases(input:readonly ContextCase[]) {
  return list(input,500).map(raw=>{
    const {caseId,record}=objectFields(raw,["caseId","record"]);
    requireValue(validCaseId(caseId));
    return {caseId,record:record as ContextCase["record"]};
  });
}

// A basis point is 0.01%. Equality passes; a rise from zero never disappears into division by zero.
function exceeds(before:bigint,after:bigint,limit:number) {
  return after*10000n > before*BigInt(10000+limit);
}

function limits({verification,charges}:ReturnType<typeof verificationEvidence>,policy:RegressionPolicy) {
  const {before:a,after:b}=verification;
  const {beforeAmount:left,afterAmount:right,amounts}=charges;
  const violations:Violation[]=[];
  if (exceeds(left,right,policy.maxCostBps)) violations.push({rule:"total_cost"});
  if (exceeds(left*BigInt(b.ok),right*BigInt(a.ok),policy.maxCostBps)) violations.push({rule:"success_cost"});
  if (policy.maxInputBps!==undefined && exceeds(BigInt(a.input!),BigInt(b.input!),policy.maxInputBps))
    violations.push({rule:"input"});
  if (policy.maxReviewBps!==undefined && exceeds(BigInt(a.reviewBytes!),BigInt(b.reviewBytes!),policy.maxReviewBps))
    violations.push({rule:"review"});
  if (policy.maxCaseCostBps!==undefined) {
    for (const [caseId,{before,after}] of amounts) {
      if (exceeds(before,after,policy.maxCaseCostBps)) violations.push({rule:"case_cost",caseId});
    }
  }
  return violations;
}

/** Always recompute from paired runs. A verification report alone cannot authorize a passing check. */
export function checkRegression(before:readonly ContextCase[],after:readonly ContextCase[],
                                rates:readonly Rate[],input:unknown) {
  const policy=parsePolicy(input);
  requireValue(Array.isArray(rates));
  const prices=rates.map(r=>objectFields(r,["provider","model","input","cached","output"]) as unknown as Rate);
  const evidence=verificationEvidence(checkedCases(before),checkedCases(after),prices,
    policy.maxReviewBps===undefined?"cost":"context");
  const {verification}=evidence;
  const blockers:string[]=verification.blockers.filter(reason=>reason!=="regression");
  const ids=new Set(verification.cases.map(row=>row.caseId));
  if (ids.size<policy.minPairs) blockers.push("min_pairs");
  if (policy.caseIds && (ids.size!==policy.caseIds.length || policy.caseIds.some(id=>!ids.has(id))))
    blockers.push("case_set");
  const violations:Violation[]=[];
  for (const {caseId,before,after} of verification.cases) {
    if (before==="ok" && (after==="error" || after==="canceled")) violations.push({rule:"business",caseId});
  }
  if (!violations.length && !blockers.length) violations.push(...limits(evidence,policy));
  const status:"fail"|"inconclusive"|"pass"=violations.length?"fail":blockers.length?"inconclusive":"pass";
  return {version:1 as const,status,policy,verification,blockers,violations};
}

export type RegressionCheck=ReturnType<typeof checkRegression>;
