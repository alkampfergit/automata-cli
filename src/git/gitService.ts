import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readConfig, readRawConfig } from "../config/configStore.js";
import { assertAzdoReady } from "../remote/azdoPrerequisites.js";
import { parseOrigin } from "../remote/originUrl.js";
import * as azdoService from "../config/azdoService.js";
import { selectBackend } from "../remote/backend.js";
import { recordCommand } from "../run/commandTrace.js";
import {
  TRUNK_CANDIDATES,
  parseLsRemoteSymref,
  parseOriginHeadRef,
  type TrunkSource,
} from "./trunkDetection.js";
import {
  invalidReleaseFlowMessage,
  isReleaseFlow,
  pickGitflowTrunk,
  planRelease,
  type ReleaseBranchState,
  type ReleaseFlow,
  type ReleaseFlowSource,
  type ReleasePr,
  type ResumePlan,
} from "./releaseFlow.js";

export interface PrCheck {
  name: string;
  status: string;
  conclusion: string | null;
  description: string;
  detailsUrl: string;
}

export interface PrComment {
  author: string;
  body: string;
  path: string;
  line: number | null;
  createdAt: string;
}

export interface PrInfo {
  number: number;
  title: string;
  state: string;
  url: string;
  checks: PrCheck[];
  sonarcloudUrl?: string;
  sonarNewIssues?: number | null;
  sonarNewIssuesNote?: string;
  sonarFailures?: SonarFailureSummary;
}

export interface SonarGateViolation {
  metricKey: string;
  status: string;
  comparator?: string;
  actualValue?: string;
  errorThreshold?: string;
}

export interface SonarIssue {
  key: string;
  rule?: string;
  severity?: string;
  type?: string;
  message: string;
  path?: string;
  line?: number | null;
  explanation?: string;
}

export interface SonarSecurityHotspot {
  key: string;
  rule: string;
  ruleName?: string;
  status: string;
  message: string;
  path?: string;
  line?: number | null;
  securityCategory?: string;
  vulnerabilityProbability?: string;
  riskDescription?: string;
  vulnerabilityDescription?: string;
  fixRecommendations?: string;
}

export interface SonarFailureSummary {
  status: "available" | "private" | "unavailable";
  qualityGateStatus?: string;
  gateViolations: SonarGateViolation[];
  issues: SonarIssue[];
  securityHotspots: SonarSecurityHotspot[];
  privateMessage?: string;
  unavailableMessage?: string;
}

function run(cmd: string, args: string[]): { stdout: string; stderr: string; status: number } {
  const startedAt = Date.now();
  const result = spawnSync(cmd, args, { encoding: "utf8" });
  const status = result.status ?? 1;
  // A no-op unless `--check --verbose` armed the sink; see `commandTrace.ts`.
  // `-1` for a command that never started, matching the other three wrappers: a
  // binary missing from PATH and one that ran and exited 1 are different faults,
  // and the trace is the only place that distinction survives. Callers keep the
  // `1` every branch below is written against.
  recordCommand(cmd, args, startedAt, result.error ? -1 : status);
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    status,
  };
}

export function getCurrentBranch(): string {
  const { stdout, status } = run("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (status !== 0) {
    throw new Error("Failed to determine current branch. Are you inside a git repository?");
  }
  return stdout.trim();
}

interface RawCheckRollup {
  name: string;
  status: string;
  conclusion: string | null;
  description: string;
  detailsUrl: string;
}

interface RawPrView {
  number: number;
  title: string;
  state: string;
  url: string;
  headRefOid: string;
  statusCheckRollup: RawCheckRollup[] | null;
}

interface CheckRunOutput {
  title: string | null;
  summary: string | null;
}

interface CheckRunApiItem {
  name: string;
  html_url: string;
  details_url: string;
  output: CheckRunOutput;
}

interface SonarProjectStatusCondition {
  status?: string;
  metricKey?: string;
  comparator?: string;
  actualValue?: string;
  errorThreshold?: string;
}

interface SonarProjectStatusResponse {
  projectStatus?: {
    status?: string;
    conditions?: SonarProjectStatusCondition[];
  };
  errors?: Array<{ msg?: string }>;
}

interface RawSonarIssue {
  key?: string;
  rule?: string;
  severity?: string;
  type?: string;
  message?: string;
  component?: string;
  line?: number;
  textRange?: {
    startLine?: number;
  };
}

interface RawSonarHotspot {
  key?: string;
  component?: string;
  securityCategory?: string;
  vulnerabilityProbability?: string;
  status?: string;
  line?: number;
  message?: string;
  ruleKey?: string;
  textRange?: {
    startLine?: number;
  };
}

interface RawSonarComponent {
  key?: string;
  path?: string;
}

interface RawSonarRule {
  key?: string;
  name?: string;
  htmlDesc?: string;
  htmlNote?: string;
}

interface SonarIssuesSearchResponse {
  paging?: {
    pageIndex?: number;
    pageSize?: number;
    total?: number;
  };
  issues?: RawSonarIssue[];
  components?: RawSonarComponent[];
  rules?: RawSonarRule[];
  errors?: Array<{ msg?: string }>;
}

interface RawSonarHotspotRule {
  key?: string;
  name?: string;
  securityCategory?: string;
  vulnerabilityProbability?: string;
  riskDescription?: string;
  vulnerabilityDescription?: string;
  fixRecommendations?: string;
}

interface SonarHotspotsSearchResponse {
  paging?: {
    pageIndex?: number;
    pageSize?: number;
    total?: number;
  };
  hotspots?: RawSonarHotspot[];
  components?: RawSonarComponent[];
  errors?: Array<{ msg?: string }>;
}

interface SonarHotspotShowResponse {
  key?: string;
  component?: RawSonarComponent;
  rule?: RawSonarHotspotRule;
  status?: string;
  line?: number;
  message?: string;
  textRange?: {
    startLine?: number;
  };
}

interface SonarFetchOk<T> {
  ok: true;
  status: number;
  data: T;
}

interface SonarFetchError {
  ok: false;
  status: number | null;
}

type SonarFetchResult<T> = SonarFetchOk<T> | SonarFetchError;

interface SonarFailureSummaryResult {
  summary: SonarFailureSummary;
  issueTotal: number | null;
  issueNote?: string;
}

interface SonarNewIssuesResult {
  total: number | null;
  note?: string;
}

const SONAR_FETCH_TIMEOUT_MS = 5000;
const SONAR_FAIL_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "CANCELLED"]);

function parseOwnerRepo(): string | null {
  const { stdout, status } = run("git", ["remote", "get-url", "origin"]);
  if (status !== 0) return null;
  const url = stdout.trim();
  const origin = parseOrigin(url);
  return origin?.kind === "github" ? `${origin.owner}/${origin.repo}` : null;
}

/** Fails early, with a clear message, when the Azure DevOps backend cannot work here. */
function assertAzdoRemote(): void {
  const { stdout, status } = run("git", ["remote", "get-url", "origin"]);
  if (status === 0 && parseOrigin(stdout)?.kind === "github") {
    throw new Error("remoteType is `azdo` but `origin` is a GitHub URL. Fix `remoteType` in .automata/config.json.");
  }
  assertAzdoReady();
}

function extractLastMarkdownUrl(markdown: string): string | null {
  const matches = [...markdown.matchAll(/\]\((https?:\/\/[^)]+)\)/g)];
  return matches.at(-1)?.[1] ?? null;
}

function fetchCheckRunOutputs(ownerRepo: string, sha: string): Map<string, { title: string; detailsUrl: string }> {
  const { stdout, status } = run("gh", [
    "api",
    `repos/${ownerRepo}/commits/${sha}/check-runs`,
    "--jq",
    ".check_runs[] | {name, html_url, details_url, output}",
  ]);
  const map = new Map<string, { title: string; detailsUrl: string }>();
  if (status !== 0) return map;
  for (const line of stdout.trim().split("\n")) {
    if (!line) continue;
    try {
      const item = JSON.parse(line) as CheckRunApiItem;
      const title = item.output?.title ?? "";
      const summaryUrl = item.output?.summary ? extractLastMarkdownUrl(item.output.summary) : null;
      const detailsUrl = summaryUrl ?? (item.details_url !== item.html_url ? item.details_url : "") ?? item.html_url;
      map.set(item.name, { title, detailsUrl });
    } catch {
      // skip malformed line
    }
  }
  return map;
}

function extractSonarProjectKey(url: string): string | null {
  try {
    const parsed = new URL(url);
    const id = parsed.searchParams.get("id");
    return id ?? null;
  } catch {
    return null;
  }
}

function buildSonarPullRequestUrl(projectKey: string, prNumber: number): string {
  return `https://sonarcloud.io/summary/new_code?id=${encodeURIComponent(projectKey)}&pullRequest=${String(prNumber)}`;
}

function resolveSonarPullRequestUrl(url: string, prNumber: number): string {
  const projectKey = extractSonarProjectKey(url);
  if (!projectKey) return url;
  return buildSonarPullRequestUrl(projectKey, prNumber);
}

function isSonarUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname;
    return hostname === "sonarcloud.io" || hostname.endsWith(".sonarcloud.io");
  } catch {
    return false;
  }
}

function stripHtml(text: string): string {
  let stripped = "";
  let inTag = false;

  for (const char of text) {
    if (char === "<") {
      inTag = true;
      stripped += " ";
      continue;
    }
    if (char === ">") {
      inTag = false;
      continue;
    }
    if (!inTag) {
      stripped += char;
    }
  }

  return stripped;
}

function normalizeText(text: string | null | undefined): string | undefined {
  if (!text) return undefined;
  const normalized = stripHtml(text).replaceAll(/\s+/g, " ").trim();
  return normalized || undefined;
}

function resolveSonarPath(componentKey: string | undefined, components: Map<string, string>): string | undefined {
  if (!componentKey) return undefined;
  const mapped = components.get(componentKey);
  if (mapped) return mapped;
  const separatorIndex = componentKey.indexOf(":");
  if (separatorIndex === -1) return undefined;
  const path = componentKey.slice(separatorIndex + 1).trim();
  return path || undefined;
}

function collectSonarComponents(
  data: { components?: { key?: string; path?: string }[] },
  components: Map<string, string>,
): void {
  for (const component of data.components ?? []) {
    if (component.key && component.path) {
      components.set(component.key, component.path);
    }
  }
}

function collectSonarRules(data: SonarIssuesSearchResponse, rules: Map<string, string>): void {
  for (const rule of data.rules ?? []) {
    if (!rule.key) continue;
    const explanation = normalizeText(rule.htmlDesc) ?? normalizeText(rule.htmlNote) ?? normalizeText(rule.name);
    if (explanation) {
      rules.set(rule.key, explanation);
    }
  }
}

function mapSonarIssuesPage(
  data: SonarIssuesSearchResponse,
  targetIssues: SonarIssue[],
  components: Map<string, string>,
  rules: Map<string, string>,
): void {
  collectSonarComponents(data, components);
  collectSonarRules(data, rules);

  for (const issue of data.issues ?? []) {
    if (!issue.key || !issue.message) continue;

    const ruleKey = issue.rule;
    const mappedIssue: SonarIssue = {
      key: issue.key,
      severity: issue.severity,
      type: issue.type,
      message: issue.message,
      path: resolveSonarPath(issue.component, components),
      line: issue.line ?? issue.textRange?.startLine ?? null,
      ...(ruleKey ? { rule: ruleKey } : {}),
      ...(ruleKey && rules.has(ruleKey) ? { explanation: rules.get(ruleKey) } : {}),
    };
    targetIssues.push(mappedIssue);
  }
}

function mapSonarHotspotsPage(
  data: SonarHotspotsSearchResponse,
  targetHotspots: RawSonarHotspot[],
  components: Map<string, string>,
): void {
  collectSonarComponents(data, components);
  targetHotspots.push(...(data.hotspots ?? []));
}

function mapSonarHotspot(
  hotspot: RawSonarHotspot,
  components: Map<string, string>,
  detail?: SonarHotspotShowResponse,
): SonarSecurityHotspot {
  const rule = detail?.rule;
  return {
    key: detail?.key ?? hotspot.key ?? "",
    rule: hotspot.ruleKey ?? rule?.key ?? "",
    ruleName: normalizeText(rule?.name),
    status: detail?.status ?? hotspot.status ?? "UNKNOWN",
    message: detail?.message ?? hotspot.message ?? "",
    path: detail?.component?.path ?? resolveSonarPath(hotspot.component, components),
    line: detail?.line ?? detail?.textRange?.startLine ?? hotspot.line ?? hotspot.textRange?.startLine ?? null,
    securityCategory: rule?.securityCategory ?? hotspot.securityCategory,
    vulnerabilityProbability: rule?.vulnerabilityProbability ?? hotspot.vulnerabilityProbability,
    riskDescription: normalizeText(rule?.riskDescription),
    vulnerabilityDescription: normalizeText(rule?.vulnerabilityDescription),
    fixRecommendations: normalizeText(rule?.fixRecommendations),
  };
}

async function fetchSonarJson<T>(apiUrl: string): Promise<SonarFetchResult<T>> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), SONAR_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(apiUrl, { signal: controller.signal });
    if (!response.ok) {
      return { ok: false, status: response.status };
    }
    return {
      ok: true,
      status: response.status,
      data: (await response.json()) as T,
    };
  } catch {
    return { ok: false, status: null };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function fetchSonarNewIssues(projectKey: string, prNumber: number, sonarcloudUrl: string): Promise<SonarNewIssuesResult> {
  const apiUrl =
    `https://sonarcloud.io/api/issues/search` +
    `?componentKeys=${encodeURIComponent(projectKey)}&pullRequest=${String(prNumber)}&resolved=false&ps=1`;
  const response = await fetchSonarJson<{ paging?: { total?: number } }>(apiUrl);
  if (!response.ok) {
    if (response.status === 401) {
      return {
        total: null,
        note: `SonarCloud project is private. Open the Sonar URL in an authenticated browser: ${sonarcloudUrl}`,
      };
    }
    return {
      total: null,
      note: "SonarCloud new-issue count is unavailable right now.",
    };
  }

  if (typeof response.data.paging?.total === "number") {
    return { total: response.data.paging.total };
  }

  return {
    total: null,
    note: "SonarCloud did not return a new-issue count for this pull request.",
  };
}

async function fetchSonarGateViolations(projectKey: string, prNumber: number): Promise<SonarFetchResult<SonarFailureSummary>> {
  const apiUrl =
    `https://sonarcloud.io/api/qualitygates/project_status` +
    `?projectKey=${encodeURIComponent(projectKey)}&pullRequest=${String(prNumber)}`;
  const response = await fetchSonarJson<SonarProjectStatusResponse>(apiUrl);
  if (!response.ok) {
    return response;
  }

  const projectStatus = response.data.projectStatus;
  const gateViolations = (projectStatus?.conditions ?? [])
    .filter((condition) => condition.status !== undefined && condition.status !== "OK")
    .map((condition) => ({
      metricKey: condition.metricKey ?? "unknown",
      status: condition.status ?? "ERROR",
      comparator: condition.comparator,
      actualValue: condition.actualValue,
      errorThreshold: condition.errorThreshold,
    }));

  return {
    ok: true,
    status: response.status,
    data: {
      status: "available",
      qualityGateStatus: projectStatus?.status,
      gateViolations,
      issues: [],
      securityHotspots: [],
    },
  };
}

async function fetchSonarIssues(projectKey: string, prNumber: number): Promise<SonarFetchResult<{ total: number | null; issues: SonarIssue[] }>> {
  const pageSize = 100;
  const issues: SonarIssue[] = [];
  const components = new Map<string, string>();
  const rules = new Map<string, string>();
  let page = 1;
  let total: number | null = null;

  while (true) {
    const apiUrl =
      `https://sonarcloud.io/api/issues/search` +
      `?componentKeys=${encodeURIComponent(projectKey)}` +
      `&pullRequest=${String(prNumber)}` +
      `&resolved=false` +
      `&ps=${String(pageSize)}` +
      `&p=${String(page)}` +
      `&additionalFields=_all`;

    const response = await fetchSonarJson<SonarIssuesSearchResponse>(apiUrl);
    if (!response.ok) {
      return response;
    }

    const paging = response.data.paging;
    total ??= paging?.total ?? null;

    mapSonarIssuesPage(response.data, issues, components, rules);

    const fetchedCount = page * (paging?.pageSize ?? pageSize);
    if (paging?.total === undefined || fetchedCount >= paging.total) {
      break;
    }
    page += 1;
  }

  return {
    ok: true,
    status: 200,
    data: {
      total,
      issues,
    },
  };
}

async function fetchSonarHotspotDetail(hotspotKey: string): Promise<SonarFetchResult<SonarHotspotShowResponse>> {
  const apiUrl = `https://sonarcloud.io/api/hotspots/show?hotspot=${encodeURIComponent(hotspotKey)}`;
  return fetchSonarJson<SonarHotspotShowResponse>(apiUrl);
}

async function fetchSonarHotspots(projectKey: string, prNumber: number): Promise<SonarFetchResult<SonarSecurityHotspot[]>> {
  const pageSize = 100;
  const rawHotspots: RawSonarHotspot[] = [];
  const components = new Map<string, string>();
  let page = 1;

  while (true) {
    const apiUrl =
      `https://sonarcloud.io/api/hotspots/search` +
      `?projectKey=${encodeURIComponent(projectKey)}` +
      `&pullRequest=${String(prNumber)}` +
      `&onlyMine=false` +
      `&sinceLeakPeriod=true` +
      `&ps=${String(pageSize)}` +
      `&p=${String(page)}`;

    const response = await fetchSonarJson<SonarHotspotsSearchResponse>(apiUrl);
    if (!response.ok) {
      return response;
    }

    const paging = response.data.paging;
    mapSonarHotspotsPage(response.data, rawHotspots, components);

    const fetchedCount = page * (paging?.pageSize ?? pageSize);
    if (paging?.total === undefined || fetchedCount >= paging.total) {
      break;
    }
    page += 1;
  }

  const detailResults = await Promise.all(rawHotspots.map((hotspot) => fetchSonarHotspotDetail(hotspot.key ?? "")));
  const securityHotspots: SonarSecurityHotspot[] = [];

  for (let index = 0; index < rawHotspots.length; index += 1) {
    const hotspot = rawHotspots[index];
    const detailResult = detailResults[index];
    if (detailResult && !detailResult.ok && detailResult.status === 401) {
      return detailResult;
    }
    securityHotspots.push(mapSonarHotspot(hotspot, components, detailResult?.ok ? detailResult.data : undefined));
  }

  return {
    ok: true,
    status: 200,
    data: securityHotspots,
  };
}

function sonarPrivateFailureSummary(sonarcloudUrl: string): SonarFailureSummary {
  return {
    status: "private",
    gateViolations: [],
    issues: [],
    securityHotspots: [],
    privateMessage: `SonarCloud project is private. Open the Sonar URL in an authenticated browser: ${sonarcloudUrl}`,
  };
}

async function fetchSonarFailureSummary(
  projectKey: string,
  prNumber: number,
  sonarcloudUrl: string,
): Promise<SonarFailureSummaryResult> {
  const [gateResult, issuesResult, hotspotsResult] = await Promise.all([
    fetchSonarGateViolations(projectKey, prNumber),
    fetchSonarIssues(projectKey, prNumber),
    fetchSonarHotspots(projectKey, prNumber),
  ]);

  if (!gateResult.ok && gateResult.status === 401) {
    return {
      summary: sonarPrivateFailureSummary(sonarcloudUrl),
      issueTotal: null,
      issueNote: `SonarCloud project is private. Open the Sonar URL in an authenticated browser: ${sonarcloudUrl}`,
    };
  }
  if (!issuesResult.ok && issuesResult.status === 401) {
    return {
      summary: sonarPrivateFailureSummary(sonarcloudUrl),
      issueTotal: null,
      issueNote: `SonarCloud project is private. Open the Sonar URL in an authenticated browser: ${sonarcloudUrl}`,
    };
  }
  if (!hotspotsResult.ok && hotspotsResult.status === 401) {
    return {
      summary: sonarPrivateFailureSummary(sonarcloudUrl),
      issueTotal: null,
      issueNote: `SonarCloud project is private. Open the Sonar URL in an authenticated browser: ${sonarcloudUrl}`,
    };
  }

  const gateViolations = gateResult.ok ? gateResult.data.gateViolations : [];
  const issues = issuesResult.ok ? issuesResult.data.issues : [];
  const securityHotspots = hotspotsResult.ok ? hotspotsResult.data : [];
  const qualityGateStatus = gateResult.ok ? gateResult.data.qualityGateStatus : undefined;
  const issueTotal = issuesResult.ok ? issuesResult.data.total : null;
  const issueNote = issuesResult.ok ? undefined : "SonarCloud new-issue count is unavailable right now.";

  if (gateViolations.length === 0 && issues.length === 0 && securityHotspots.length === 0 && !qualityGateStatus) {
    return {
      summary: {
        status: "unavailable",
        gateViolations: [],
        issues: [],
        securityHotspots: [],
        unavailableMessage: "SonarCloud failure details are unavailable right now.",
      },
      issueTotal,
      issueNote,
    };
  }

  return {
    summary: {
      status: "available",
      qualityGateStatus,
      gateViolations,
      issues,
      securityHotspots,
    },
    issueTotal,
    issueNote,
  };
}

interface SonarCheckSummary {
  sonarcloudUrl: string;
  sonarNewIssues: number | null | undefined;
  sonarNewIssuesNote: string | undefined;
  sonarFailures?: SonarFailureSummary;
}

async function describeSonarCheck(sonarCheck: PrCheck, prNumber: number): Promise<SonarCheckSummary> {
  const sonarcloudUrl = resolveSonarPullRequestUrl(sonarCheck.detailsUrl, prNumber);
  const projectKey = extractSonarProjectKey(sonarcloudUrl);

  if (!projectKey) {
    return {
      sonarcloudUrl,
      sonarNewIssues: null,
      sonarNewIssuesNote: "Could not determine the SonarCloud project key from the check URL.",
    };
  }

  if (sonarCheck.conclusion !== null && SONAR_FAIL_CONCLUSIONS.has(sonarCheck.conclusion)) {
    const sonarSummary = await fetchSonarFailureSummary(projectKey, prNumber, sonarcloudUrl);
    return {
      sonarcloudUrl,
      sonarNewIssues: sonarSummary.issueTotal,
      sonarNewIssuesNote: sonarSummary.issueNote,
      sonarFailures: sonarSummary.summary,
    };
  }

  const sonarNewIssuesResult = await fetchSonarNewIssues(projectKey, prNumber, sonarcloudUrl);
  return {
    sonarcloudUrl,
    sonarNewIssues: sonarNewIssuesResult.total,
    sonarNewIssuesNote: sonarNewIssuesResult.note,
  };
}

async function getPrInfoGh(branch: string): Promise<PrInfo | null> {
  const { stdout, stderr, status } = run("gh", [
    "pr",
    "view",
    branch,
    "--json",
    "number,title,state,url,headRefOid,statusCheckRollup",
  ]);
  if (status !== 0) {
    if (stderr.includes("no pull requests found") || stderr.includes("Could not resolve")) {
      return null;
    }
    throw new Error(stderr.trim() || "Failed to query GitHub. Is `gh` installed and authenticated?");
  }
  const raw = JSON.parse(stdout) as RawPrView;

  const statusChecks = raw.statusCheckRollup ?? [];
  const failedChecks = statusChecks.filter(
    (c) => c.conclusion !== null && ["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "CANCELLED"].includes(c.conclusion),
  );
  const sonarNeedsCheckRunOutput = statusChecks.some(
    (c) => (isSonarUrl(c.detailsUrl) || c.name.toLowerCase().includes("sonar")) && !extractSonarProjectKey(c.detailsUrl),
  );
  const ownerRepo = failedChecks.length > 0 || sonarNeedsCheckRunOutput ? parseOwnerRepo() : null;
  const checkOutputs = ownerRepo ? fetchCheckRunOutputs(ownerRepo, raw.headRefOid) : new Map();

  const checks: PrCheck[] = statusChecks.map((c) => {
    const enriched = checkOutputs.get(c.name);
    return {
      name: c.name,
      status: c.status,
      conclusion: c.conclusion,
      description: enriched?.title || c.description || "",
      detailsUrl: enriched?.detailsUrl || c.detailsUrl || "",
    };
  });

  return withSonar({ number: raw.number, title: raw.title, state: raw.state, url: raw.url, checks });
}

/** Adds the SonarCloud summary when one of the checks points at SonarCloud. */
async function withSonar(pr: PrInfo): Promise<PrInfo> {
  const sonarCheck = pr.checks.find((c) => isSonarUrl(c.detailsUrl));
  if (sonarCheck === undefined) return pr;
  const sonar = await describeSonarCheck(sonarCheck, pr.number);
  return {
    ...pr,
    sonarcloudUrl: sonar.sonarcloudUrl,
    sonarNewIssues: sonar.sonarNewIssues,
    sonarNewIssuesNote: sonar.sonarNewIssuesNote,
    ...(sonar.sonarFailures === undefined ? {} : { sonarFailures: sonar.sonarFailures }),
  };
}

export async function getPrInfo(branch: string): Promise<PrInfo | null> {
  const config = readConfig();
  if (selectBackend(config) === "azdo") {
    assertAzdoRemote();
    const pr = azdoService.getPrInfo(branch === getCurrentBranch() ? undefined : branch);
    return pr === null ? null : withSonar(pr);
  }
  return getPrInfoGh(branch);
}

export function isUpstreamGone(branch: string): boolean {
  const { status } = run("git", ["ls-remote", "--exit-code", "--heads", "origin", branch]);
  // exit code 2 means the ref was not found (upstream is gone)
  return status !== 0;
}

export function hasUncommittedChanges(excludePaths: string[] = []): boolean {
  const args = ["status", "--porcelain"];
  if (excludePaths.length > 0) {
    // Pathspec magic, so a file automata created itself cannot make the tree
    // look dirty to automata.
    args.push("--", ".", ...excludePaths.map((path) => `:(exclude)${path}`));
  }
  const { stdout } = run("git", args);
  return stdout.trim().length > 0;
}

export function checkoutAndPull(targetBranch: string): void {
  const checkout = run("git", ["checkout", targetBranch]);
  if (checkout.status !== 0) {
    throw new Error(`Failed to checkout ${targetBranch}: ${checkout.stderr.trim()}`);
  }
  // `--ff-only` rather than a bare `git pull`: without a strategy on the
  // command line the result depends on the machine's `pull.rebase` / `pull.ff`
  // configuration, and where neither is set git refuses outright with
  // "Need to specify how to reconcile divergent branches". Fast-forward is what
  // this command has always meant — it runs after the branch was merged.
  const pull = run("git", ["pull", "--ff-only"]);
  if (pull.status !== 0) {
    throw new Error(`Failed to pull ${targetBranch}: ${pull.stderr.trim()}`);
  }
}

export interface GitCommandResult {
  ok: boolean;
  stderr: string;
}

function gitCommand(args: string[]): GitCommandResult {
  const { stderr, status } = run("git", args);
  return { ok: status === 0, stderr: stderr.trim() };
}

/** `git checkout <branch>` — does not create the branch. */
export function checkoutBranch(branch: string): GitCommandResult {
  return gitCommand(["checkout", branch]);
}

/** `git checkout -b <branch> origin/<branch>` — create a local tracking branch. */
export function createTrackingBranch(branch: string): GitCommandResult {
  return gitCommand(["checkout", "-b", branch, `origin/${branch}`]);
}

/**
 * Fetch a branch *into its remote-tracking ref*.
 *
 * `git fetch origin <branch>` writes only `FETCH_HEAD`, so for a branch created
 * after this checkout was cloned it would succeed while leaving
 * `refs/remotes/origin/<branch>` absent — and `createTrackingBranch` would then
 * fail. That is the common case for `do-work`: the branch was made on another
 * machine. The refspec is forced so a force-pushed pull request branch updates
 * rather than being rejected as a non-fast-forward.
 */
export function fetchBranch(branch: string): GitCommandResult {
  return gitCommand(["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
}

/**
 * `git pull --ff-only` — fast-forward only, so a diverged branch fails loudly
 * instead of being silently merged by an unattended tool.
 */
export function pullFastForwardOnly(branch?: string): GitCommandResult {
  return gitCommand(branch === undefined ? ["pull", "--ff-only"] : ["pull", "--ff-only", "origin", branch]);
}

/** `git rev-parse --verify <ref>` — the commit sha, or null when the ref does not exist. */
export function revParse(ref: string): string | null {
  const { stdout, status } = run("git", ["rev-parse", "--verify", "--quiet", ref]);
  if (status !== 0) return null;
  const sha = stdout.trim();
  return sha.length === 0 ? null : sha;
}

/**
 * `git merge-base --is-ancestor` — is the first commit reachable from the second?
 *
 * A commit is its own ancestor, so an equal pair answers true.
 */
export function isAncestorCommit(maybeAncestor: string, descendant: string): boolean {
  return run("git", ["merge-base", "--is-ancestor", maybeAncestor, descendant]).status === 0;
}

/** `git reset --hard <ref>` — moves the current branch, discarding local commits past `ref`. */
export function resetHardTo(ref: string): GitCommandResult {
  return gitCommand(["reset", "--hard", ref]);
}

/** One commit present on the head ref and absent from the upstream ref. */
export interface DivergentCommit {
  sha: string;
  /**
   * True when the same patch is already part of the upstream history under a
   * different sha — `git cherry`'s `-` marker.
   */
  alreadyUpstream: boolean;
}

export interface DivergenceReport {
  /** `upstream..head`, oldest first, merge commits excluded — see `merges`. */
  commits: DivergentCommit[];
  /**
   * How many commits in the same range are merges.
   *
   * Counted separately because `git cherry` cannot compute a patch-id for a
   * merge and silently leaves it out of its output. An empty `commits` next to
   * a non-zero `merges` therefore means "this range holds content this report
   * cannot classify", not "this range is empty".
   */
  merges: number;
}

const CHERRY_LINE = /^([+-]) ([0-9a-f]+)$/;

/**
 * What the head ref has that the upstream ref does not, and how much of it is
 * already upstream under a different sha.
 *
 * `git cherry` compares patch-ids, which is the only thing that can tell a
 * rebased-but-identical commit apart from work that exists nowhere else.
 *
 * Returns null when either command fails or prints a line this cannot parse, so
 * an unreadable repository can never be mistaken for a safe one by a caller
 * that is deciding whether to move a branch.
 */
export function describeDivergence(upstream: string, head: string): DivergenceReport | null {
  const cherry = run("git", ["cherry", upstream, head]);
  if (cherry.status !== 0) return null;

  const commits: DivergentCommit[] = [];
  for (const line of cherry.stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const match = CHERRY_LINE.exec(trimmed);
    if (match === null) return null;
    commits.push({ sha: match[2], alreadyUpstream: match[1] === "-" });
  }

  const merges = run("git", ["rev-list", "--count", "--merges", `${upstream}..${head}`]);
  if (merges.status !== 0) return null;
  const count = Number.parseInt(merges.stdout.trim(), 10);
  if (!Number.isInteger(count)) return null;

  return { commits, merges: count };
}

/** The `git rebase` words that fix the strategy; `rebaseOnto` and `git rebase-prs` both start from them. */
export const REBASE_STRATEGY_ARGS: readonly string[] = ["rebase", "--no-reapply-cherry-picks"];

/**
 * `git rebase --no-reapply-cherry-picks <ref>` — replay the current branch onto
 * `ref`, dropping every commit already upstream as the same patch.
 *
 * The flag is named rather than left to default because `rebase.reapplyCherryPicks`
 * is a repository-level setting: with it on, the commits the caller established
 * were already upstream get replayed instead of dropped, so the same patch is
 * offered to a tree that already carries it. This module refuses to depend on
 * the machine's git configuration — that dependency is what made a diverged
 * branch unrecoverable in the first place.
 *
 * Unlike the other wrappers this reports stdout *and* stderr. git writes the
 * `CONFLICT (content): Merge conflict in <file>` lines — the only part of the
 * output that names what actually failed — to stdout, so a caller reporting
 * `stderr` alone would tell the operator a rebase conflicted and nothing more.
 */
export function rebaseOnto(ref: string): GitCommandResult {
  const { stdout, stderr, status } = run("git", [...REBASE_STRATEGY_ARGS, ref]);
  const detail = [stdout.trim(), stderr.trim()].filter((part) => part.length > 0).join("\n");
  return { ok: status === 0, stderr: detail };
}

/** `git rebase --abort` — back to the tip the branch was on before the rebase. */
export function abortRebase(): GitCommandResult {
  return gitCommand(["rebase", "--abort"]);
}

/**
 * The git state paths that exist only while a *rebase* is halted mid-way.
 *
 * `rebase-merge` belongs to the merge backend and is unambiguous. `rebase-apply`
 * is not: git uses that same directory for an interrupted `git am`, and only the
 * marker file inside it says which — `rebasing` for a rebase, `applying` for an
 * `am`. Testing the directory would make someone's halted `git am` read as a
 * rebase of ours, and the caller would then try to abort it.
 */
const REBASE_STATE_PATHS = ["rebase-merge", "rebase-apply/rebasing"];

/**
 * Is a rebase halted part-way through in this checkout?
 *
 * `git rebase` exits non-zero for two unrelated situations: a replayed commit
 * conflicted, which leaves the rebase in progress to be resolved or aborted;
 * or git refused before replaying anything — a pre-rebase hook that rejected
 * it, a locked ref, an upstream that cannot be read. Only the first is a
 * conflict, and only the first has anything to abort.
 *
 * `git rev-parse --git-path` resolves the state paths against the real git
 * directory, which a linked worktree does not share with the main checkout.
 *
 * This answers only whether a rebase is halted, not whose it is. The caller
 * establishes that by asking before it starts one of its own.
 */
export function isRebaseInProgress(): boolean {
  return REBASE_STATE_PATHS.some((name) => {
    const { stdout, status } = run("git", ["rev-parse", "--git-path", name]);
    if (status !== 0) return false;
    const path = stdout.trim();
    return path.length > 0 && existsSync(path);
  });
}

export function fetchPrune(): void {
  const result = run("git", ["fetch", "--prune"]);
  if (result.status !== 0) {
    throw new Error(`Failed to fetch --prune: ${result.stderr.trim()}`);
  }
}

export function deleteLocalBranch(branch: string): void {
  const result = run("git", ["branch", "-D", branch]);
  if (result.status !== 0) {
    throw new Error(`Failed to delete branch ${branch}: ${result.stderr.trim()}`);
  }
}

/* -------------------------------------------------------------------------- *
 * Repository hygiene primitives
 *
 * `do-work`'s once-per-tick pre-flight (`git/repoHygiene.ts`) sequences these.
 * They live here because this module owns the process runner; the policy —
 * which branch to keep, delete or rescue — deliberately does not.
 * -------------------------------------------------------------------------- */

/** Every local branch, short name, in `git`'s own (refname) order. */
export function listLocalBranches(): string[] {
  const { stdout, status } = run("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
  if (status !== 0) return [];
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * The branch names that exist on `origin`, or null when the remote could not be
 * asked.
 *
 * Null and `[]` must stay distinguishable: the caller treats "absent from this
 * list" as proof that a branch has no remote and may be deletable, so an
 * unreachable remote has to read as "unknown", never as "no branches exist".
 */
export function listRemoteBranches(): string[] | null {
  const { stdout, status } = run("git", ["ls-remote", "--heads", "origin"]);
  if (status !== 0) return null;
  const names: string[] = [];
  for (const line of stdout.split("\n")) {
    // `<sha>\trefs/heads/<name>`; a branch name may itself contain slashes.
    const match = /^[0-9a-f]+\s+refs\/heads\/(.+)$/.exec(line.trim());
    if (match) names.push(match[1]);
  }
  return names;
}

/** `git checkout -b <branch>` — create and switch to a branch at the current HEAD. */
export function createBranchAtHead(branch: string): GitCommandResult {
  return gitCommand(["checkout", "-b", branch]);
}

/**
 * Does `.gitignore` match this path, *and* is it untracked?
 *
 * Both halves come free from `git check-ignore`'s exit status: it consults the
 * index by default, so a path the repository actually tracks answers "not
 * ignored" even when a pattern matches it. That is the distinction
 * `stageAllExcept` needs — an ignored, untracked path can be dropped from its
 * pathspec, a tracked one never can.
 *
 * Anything other than a clean exit 0 answers false, including git failing
 * outright: keeping an exclusion is the pre-existing behaviour, and it can never
 * cause a file to be committed that should not be.
 */
export function pathIsIgnored(path: string): boolean {
  return run("git", ["check-ignore", "-q", "--", path]).status === 0;
}

/**
 * Stage everything except the given paths.
 *
 * `-A` is the only form that stages untracked files, deletions and
 * modifications together, which is exactly the set `hasUncommittedChanges`
 * counts — anything it counts and this misses would leave the tree dirty. The
 * exclusion mirrors that function's, so automata's own run lock is not committed
 * by the rescue that the lock's own run performs.
 *
 * Exclusions the repository already ignores are dropped before the pathspec is
 * built, because naming an ignored path in one makes `git add` fail:
 *
 *     $ git add -A -- . ':(exclude).automata/automata.lock'
 *     The following paths are ignored by one of your .gitignore files:
 *     .automata/automata.lock
 *     exit=1
 *
 * — and it fails *after* staging everything it was asked to, so the caller sees
 * a failure for work that succeeded. `:(exclude)` does not spare a path from
 * that check, and bare `git add -A` never stages an ignored path anyway, so
 * dropping the exclusion is both necessary and free.
 */
export function stageAllExcept(excludePaths: string[]): GitCommandResult {
  const needed = excludePaths.filter((path) => !pathIsIgnored(path));
  const args = ["add", "-A"];
  if (needed.length > 0) {
    args.push("--", ".", ...needed.map((path) => `:(exclude)${path}`));
  }
  return gitCommand(args);
}

/** `git commit -m <message>` — commits what is already staged, nothing more. */
export function commitStaged(message: string): GitCommandResult {
  return gitCommand(["commit", "-m", message]);
}

/**
 * `git push -u origin <branch>` — pushes the *named* branch, so it works
 * without checking it out.
 */
export function pushSetUpstream(branch: string): GitCommandResult {
  return gitCommand(["push", "-u", "origin", branch]);
}

/**
 * How many commits `branch` has that `baseBranch` does not, or null when the
 * question could not be answered.
 *
 * Null is the answer that matters: the caller only deletes a branch on a
 * confirmed zero, so a missing ref or unparseable output must never look like
 * "nothing would be lost".
 */
export function countCommitsNotIn(baseBranch: string, branch: string): number | null {
  const { stdout, status } = run("git", ["rev-list", "--count", `${baseBranch}..${branch}`]);
  if (status !== 0) return null;
  const trimmed = stdout.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return Number(trimmed);
}

/** `git fetch --prune origin` — drops the remote-tracking refs of branches that origin no longer has. */
export function fetchPruneOrigin(): GitCommandResult {
  return gitCommand(["fetch", "--prune", "origin"]);
}

/**
 * How many commits of `branch` no `origin` branch has, or null when it could not be counted.
 *
 * Null stays apart from 0 so the caller never reads "could not ask" as "nothing would be lost".
 */
export function countUnpushedCommits(branch: string): number | null {
  const { stdout, status } = run("git", ["rev-list", "--count", branch, "--not", "--remotes=origin"]);
  if (status !== 0) return null;
  const trimmed = stdout.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

/** `git push origin --delete <branch>` — removes a branch from origin. */
export function deleteRemoteBranch(branch: string): GitCommandResult {
  return gitCommand(["push", "origin", "--delete", branch]);
}

/**
 * `git branch -D <branch>` — the non-throwing sibling of `deleteLocalBranch`.
 *
 * The pre-flight reports a failed deletion as one branch it kept, rather than
 * letting it abort a tick that has other work to do.
 */
export function forceDeleteLocalBranch(branch: string): GitCommandResult {
  return gitCommand(["branch", "-D", branch]);
}

interface RawReviewThreadComment {
  author: { login: string };
  body: string;
  path: string;
  line: number | null;
  createdAt: string;
}

interface RawReviewThread {
  isResolved: boolean;
  isOutdated: boolean;
  comments: { nodes: RawReviewThreadComment[] };
}

interface RawGraphQlResponse {
  data: {
    repository: {
      pullRequest: {
        reviewThreads: { nodes: RawReviewThread[] };
      };
    };
  };
}

const REVIEW_THREADS_QUERY = `
query($owner:String!,$repo:String!,$prNumber:Int!){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$prNumber){
      reviewThreads(first:100){
        nodes{
          isResolved
          isOutdated
          comments(first:1){
            nodes{ author{login} body path line createdAt }
          }
        }
      }
    }
  }
}`.trim();

function getPrCommentsGh(branch: string): PrComment[] | null {
  // Step 1: get PR number
  const prView = run("gh", ["pr", "view", branch, "--json", "number"]);
  if (prView.status !== 0) {
    if (prView.stderr.includes("no pull requests found") || prView.stderr.includes("Could not resolve")) {
      return null;
    }
    throw new Error(prView.stderr.trim() || "Failed to query GitHub. Is `gh` installed and authenticated?");
  }
  const { number: prNumber } = JSON.parse(prView.stdout) as { number: number };

  // Step 2: resolve owner/repo
  const ownerRepo = parseOwnerRepo();
  if (!ownerRepo) {
    throw new Error("Could not determine GitHub owner/repo from git remote. Is 'origin' set to a GitHub URL?");
  }
  const slashIdx = ownerRepo.indexOf("/");
  const owner = ownerRepo.slice(0, slashIdx);
  const repo = ownerRepo.slice(slashIdx + 1);

  // Step 3: fetch review threads via GraphQL
  const gql = run("gh", [
    "api", "graphql",
    "-f", `query=${REVIEW_THREADS_QUERY}`,
    "-f", `owner=${owner}`,
    "-f", `repo=${repo}`,
    "-F", `prNumber=${String(prNumber)}`,
  ]);
  if (gql.status !== 0) {
    throw new Error(gql.stderr.trim() || "Failed to query GitHub GraphQL API.");
  }
  const response = JSON.parse(gql.stdout) as RawGraphQlResponse;
  const threads = response.data.repository.pullRequest.reviewThreads.nodes;
  return threads
    .filter((t) => !t.isResolved && t.comments.nodes.length > 0)
    .map((t) => {
      const c = t.comments.nodes[0] as RawReviewThreadComment;
      return {
        author: c.author.login,
        body: c.body,
        path: c.path,
        line: c.line ?? null,
        createdAt: c.createdAt,
      };
    });
}

export function getPrComments(branch: string): PrComment[] | null {
  const config = readConfig();
  if (selectBackend(config) === "azdo") {
    assertAzdoRemote();
    return azdoService.getPrComments(branch);
  }
  return getPrCommentsGh(branch);
}

export type PrCommentsResult =
  | { ok: true; branch: string; comments: PrComment[] }
  | { ok: false; kind: "no-pr"; branch: string }
  | { ok: false; kind: "error"; message: string };

export function resolveCurrentBranchComments(): PrCommentsResult {
  let branch: string;
  try {
    branch = getCurrentBranch();
  } catch (err) {
    return { ok: false, kind: "error", message: (err as Error).message };
  }
  let raw: PrComment[] | null;
  try {
    raw = getPrComments(branch);
  } catch (err) {
    return { ok: false, kind: "error", message: (err as Error).message };
  }
  if (raw === null) return { ok: false, kind: "no-pr", branch };
  return { ok: true, branch, comments: raw };
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

/**
 * `ls-remote` probe in the positive sense the trunk search reads in. Shares the
 * one implementation with `isUpstreamGone` so there is a single answer to "does
 * origin have this branch?".
 */
export function remoteBranchExists(branch: string): boolean {
  return !isUpstreamGone(branch);
}

export type TrunkResolution =
  | { ok: true; branch: string; source: TrunkSource }
  | { ok: false; attempted: string[] };

/**
 * Work out which branch `origin` treats as its trunk.
 *
 * The order matters. `origin/HEAD` is a local ref and costs nothing, but a clone
 * made with `--single-branch` never writes it — which is exactly the situation
 * this exists for — so the remote's advertised symref has to back it up, and a
 * probe of the usual names backs *that* up for a remote that advertises no HEAD.
 */
export function resolveTrunkBranch(): TrunkResolution {
  // Raw, not `readConfig()`: that one resolves every prompt-file reference and
  // throws when one is missing, so an unrelated stale `doWork.prompts` path
  // would block a release that never reads those prompts.
  const configured = readRawConfig().git?.trunkBranch?.trim();
  if (configured) {
    return { ok: true, branch: configured, source: "config" };
  }

  const attempted: string[] = [];

  attempted.push("origin/HEAD");
  const head = run("git", ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  if (head.status === 0) {
    const branch = parseOriginHeadRef(head.stdout);
    if (branch !== null) return { ok: true, branch, source: "origin-head" };
  }

  attempted.push("git ls-remote --symref origin HEAD");
  const symref = run("git", ["ls-remote", "--symref", "origin", "HEAD"]);
  if (symref.status === 0) {
    const branch = parseLsRemoteSymref(symref.stdout);
    if (branch !== null) return { ok: true, branch, source: "ls-remote" };
  }

  for (const candidate of TRUNK_CANDIDATES) {
    attempted.push(`origin/${candidate}`);
    if (remoteBranchExists(candidate)) {
      return { ok: true, branch: candidate, source: "probe" };
    }
  }

  return { ok: false, attempted };
}

export type FetchResult = { ok: true } | { ok: false; message: string };

/**
 * Bring down every tag plus the trunk ref itself.
 *
 * The refspec is explicit on purpose: a `--single-branch` clone configures
 * `remote.origin.fetch` for its one branch, so `git fetch origin <trunk>` would
 * update `FETCH_HEAD` and never create `refs/remotes/origin/<trunk>` — which is
 * the ref the version is inferred from.
 */
export function fetchTrunkAndTags(trunk: string): FetchResult {
  const { status, stderr } = run("git", [
    "fetch", "--tags", "origin",
    `+refs/heads/${trunk}:refs/remotes/origin/${trunk}`,
  ]);
  if (status !== 0) {
    return { ok: false, message: stderr.trim() || `git fetch --tags origin ${trunk} failed.` };
  }
  return { ok: true };
}

export function localBranchExists(branch: string): boolean {
  const { status } = run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  return status === 0;
}

/**
 * Commits on `origin/<trunk>` that the local branch of the same name does not
 * have. Zero when there is no local branch at all — that is "nothing to be
 * behind", not "behind by nothing", and `rev-list` would exit 128 on the missing
 * ref if it were asked.
 */
export function trunkBehindCount(trunk: string): number {
  if (!localBranchExists(trunk)) return 0;
  const { stdout, status } = run("git", [
    "rev-list", "--count",
    `refs/heads/${trunk}..refs/remotes/origin/${trunk}`,
  ]);
  if (status !== 0) return 0;
  const count = Number.parseInt(stdout.trim(), 10);
  return Number.isNaN(count) ? 0 : count;
}

/** Latest semver tag reachable from `ref`, which is normally `origin/<trunk>`. */
export function getLatestTagOnTrunk(ref: string): string | null {
  const { stdout, status } = run("git", [
    "describe", "--tags", "--abbrev=0",
    "--match", "[0-9]*.[0-9]*.[0-9]*",
    "--match", "v[0-9]*.[0-9]*.[0-9]*",
    ref,
  ]);
  if (status !== 0) return null;
  const tag = stdout.trim();
  const m = SEMVER_RE.exec(tag);
  if (!m) return null;
  return `${m[1]}.${m[2]}.${m[3]}`;
}

export function bumpMinorVersion(version: string): string {
  const m = SEMVER_RE.exec(version);
  if (!m) throw new Error(`Invalid semver: ${version}`);
  return `${m[1]}.${String(Number(m[2]) + 1)}.0`;
}

export function tagExists(version: string): boolean {
  const { stdout, status, stderr } = run("git", ["tag", "-l", version]);
  if (status !== 0) {
    throw new Error(`Command failed: git tag -l ${version}\n${stderr.trim()}`);
  }
  return stdout.trim().length > 0;
}

export type RemoteBranchProbe = { ok: true; exists: boolean } | { ok: false; message: string };

/**
 * Ask `origin` whether it has `branch`, telling "no" apart from "could not ask".
 * `ls-remote --exit-code` exits 2 for a missing ref and something else (128 for
 * an unreachable remote) on failure — a distinction `remoteBranchExists` drops,
 * which is fine for a probe with fallbacks and wrong for one that picks a flow.
 *
 * The pattern is the full `refs/heads/<branch>` ref: `ls-remote` matches a short
 * pattern as a tail glob, so `develop` alone would also match `feature/develop`.
 */
export function probeRemoteBranch(branch: string): RemoteBranchProbe {
  const ref = `refs/heads/${branch}`;
  const { status, stderr } = run("git", ["ls-remote", "--exit-code", "origin", ref]);
  if (status === 0) return { ok: true, exists: true };
  if (status === 2) return { ok: true, exists: false };
  return {
    ok: false,
    message: stderr.trim() || `git ls-remote --exit-code origin ${ref} failed.`,
  };
}

export type ReleaseFlowResolution =
  | { ok: true; flow: ReleaseFlow; source: ReleaseFlowSource }
  | { ok: false; message: string };

/**
 * Work out which release procedure applies: `git.releaseFlow` if set, otherwise
 * gitflow when `origin` has a `develop` branch and trunk when it does not.
 *
 * The remote is asked directly because a `--single-branch` clone has no
 * `refs/remotes/origin/develop` to look at. A failed probe refuses rather than
 * guessing: a transient network error must not quietly select the other flow.
 */
export function resolveReleaseFlow(): ReleaseFlowResolution {
  // Raw for the same reason as `resolveTrunkBranch`: prompt references are
  // irrelevant here and must not be able to block a release.
  const configured: unknown = readRawConfig().git?.releaseFlow;
  if (configured !== undefined) {
    if (!isReleaseFlow(configured)) return { ok: false, message: invalidReleaseFlowMessage(configured) };
    return { ok: true, flow: configured, source: "config" };
  }

  const develop = probeRemoteBranch("develop");
  if (!develop.ok) {
    return {
      ok: false,
      message:
        `Could not check whether origin has a 'develop' branch to choose the release flow.\n${develop.message}\n` +
        "Set it explicitly with: automata config set git-release-flow <gitflow|trunk>",
    };
  }
  return develop.exists
    ? { ok: true, flow: "gitflow", source: "develop-present" }
    : { ok: true, flow: "trunk", source: "develop-absent" };
}

export type ReleasePreconditionResult = { ok: true } | { ok: false; message: string };

/**
 * The checks that must hold before `publish-release` touches anything: the run
 * starts from the flow's branch — `develop` for gitflow, the trunk for trunk —
 * and the working tree is clean.
 *
 * They live here rather than in the command so the command stays a thin printer
 * of whatever this decides.
 */
export function checkReleasePreconditions(expectedBranch: string): ReleasePreconditionResult {
  let branch: string;
  try {
    branch = getCurrentBranch();
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
  if (branch !== expectedBranch) {
    return {
      ok: false,
      message: `publish-release must be run from the '${expectedBranch}' branch (currently on '${branch}').`,
    };
  }
  if (hasUncommittedChanges()) {
    return {
      ok: false,
      message: "You have uncommitted changes. Commit or stash them before publishing a release.",
    };
  }
  return { ok: true };
}

export type GitflowTrunkResult =
  | { ok: true; branch: string; source: TrunkSource }
  | { ok: false; message: string };

/**
 * Apply the gitflow rule to a detected trunk: `develop` is never the release
 * trunk unless configured. The remote is asked only when the rule can matter.
 */
export function resolveGitflowTrunk(trunk: { branch: string; source: TrunkSource }): GitflowTrunkResult {
  if (trunk.source === "config" || trunk.branch !== "develop") {
    return { ok: true, branch: trunk.branch, source: trunk.source };
  }
  const present: string[] = [];
  for (const candidate of TRUNK_CANDIDATES) {
    const probe = probeRemoteBranch(candidate);
    if (!probe.ok) {
      return { ok: false, message: `Could not check whether origin has '${candidate}'.\n${probe.message}` };
    }
    if (probe.exists) present.push(candidate);
  }
  return pickGitflowTrunk({ branch: trunk.branch, source: trunk.source as "origin-head" | "ls-remote" | "probe" }, present);
}

export type ReleaseBranchInspection =
  | { ok: true; state: ReleaseBranchState }
  | { ok: false; message: string };

type PrLookup = { ok: true; pr: ReleasePr | null } | { ok: false };

/** A failed or malformed `gh` answer is `ok: false` (unknown), never "no pull request". */
function lookupOpenReleasePr(branch: string): PrLookup {
  const { stdout, status } = run("gh", [
    "pr", "list", "--head", branch, "--state", "open", "--json", "number,baseRefName", "--limit", "1",
  ]);
  if (status !== 0) return { ok: false };
  try {
    const rows = JSON.parse(stdout) as { number: number; baseRefName: string }[];
    if (!Array.isArray(rows)) return { ok: false };
    return { ok: true, pr: rows.length > 0 ? { number: rows[0].number, base: rows[0].baseRefName } : null };
  } catch {
    return { ok: false };
  }
}

function revOf(ref: string): string | null {
  const { stdout, status } = run("git", ["rev-parse", "--verify", "--quiet", ref]);
  return status === 0 ? stdout.trim() : null;
}

/**
 * Read-only look at `release/<version>`: local, remote (fetched so the tip can be
 * compared) and the open pull request. A failed `gh` marks the pull request
 * unknown (`prUnknown`), which `--resume` refuses; a failed remote probe refuses, since "could not ask" is not "absent".
 */
export function inspectReleaseBranch(version: string): ReleaseBranchInspection {
  const branch = `release/${version}`;
  const probe = probeRemoteBranch(branch);
  if (!probe.ok) return { ok: false, message: `Could not check origin for ${branch}.\n${probe.message}` };
  const local = localBranchExists(branch);
  let diverged = false;
  if (probe.exists) {
    const fetched = run("git", ["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    if (fetched.status !== 0) {
      return { ok: false, message: `Failed to fetch ${branch} from origin.\n${fetched.stderr.trim()}` };
    }
    if (local) diverged = revOf(`refs/heads/${branch}`) !== revOf(`refs/remotes/origin/${branch}`);
  }
  const lookup: PrLookup = local || probe.exists ? lookupOpenReleasePr(branch) : { ok: true, pr: null };
  return {
    ok: true,
    state: { local, remote: probe.exists, diverged, pr: lookup.ok ? lookup.pr : null, prUnknown: !lookup.ok },
  };
}

/** `CHANGELOG.md` as committed at `ref`; `null` when absent, like `readChangelog`. */
export function readChangelogFromRef(ref: string): string | null {
  const { stdout, status } = run("git", ["show", `${ref}:CHANGELOG.md`]);
  return status === 0 ? stdout : null;
}

/** Throws unless origin now has the trunk tip and the tag this run created. */
export function verifyReleasePublished(version: string, trunk: string): void {
  const remote = run("git", ["ls-remote", "origin", `refs/heads/${trunk}`, `refs/tags/${version}`]);
  if (remote.status !== 0) throw new Error(`Could not verify the release on origin.\n${remote.stderr.trim()}`);
  const remoteTip = remote.stdout.split("\n").find((l) => l.endsWith(`refs/heads/${trunk}`))?.split(/\s+/)[0];
  const hasTag = remote.stdout.split("\n").some((l) => l.endsWith(`refs/tags/${version}`));
  const localTip = revOf(`refs/heads/${trunk}`);
  if (!hasTag || remoteTip === undefined || remoteTip !== localTip) {
    throw new Error(
      `Push finished but origin does not show '${trunk}' at the release commit with tag '${version}'. ` +
        "Check the remote before retrying.",
    );
  }
}

const PR_MERGED_ATTEMPTS = 5;
const PR_MERGED_DELAY_MS = 2000;

function pauseMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Throws unless GitHub reports pull request `number` as MERGED. GitHub marks it
 * merged a moment after the push, so the state is polled a few times.
 */
export function verifyReleasePrMerged(number: number, attempts = PR_MERGED_ATTEMPTS, delayMs = PR_MERGED_DELAY_MS): void {
  let last = "unknown";
  for (let i = 0; i < attempts; i++) {
    if (i > 0) pauseMs(delayMs);
    const { stdout, status, stderr } = run("gh", ["pr", "view", String(number), "--json", "state"]);
    if (status !== 0) {
      last = `lookup failed: ${stderr.trim()}`;
      continue;
    }
    try {
      last = (JSON.parse(stdout) as { state?: string }).state ?? "unknown";
    } catch {
      last = "unreadable answer from gh";
      continue;
    }
    if (last === "MERGED") return;
  }
  throw new Error(
    `The refs are on origin, but pull request #${String(number)} is not reported as merged (${last}). ` +
      "The release is not confirmed complete; check the pull request before telling anyone it is done.",
  );
}

/** The release pull request in any state, for the closing report. Best effort. */
export function describeReleasePr(version: string): string | null {
  const { stdout, status } = run("gh", [
    "pr", "list", "--head", `release/${version}`, "--state", "all", "--json", "number,state", "--limit", "1",
  ]);
  if (status !== 0) return null;
  try {
    const rows = JSON.parse(stdout) as { number: number; state: string }[];
    return rows.length > 0 ? `Pull request #${String(rows[0].number)} is ${rows[0].state}.` : null;
  } catch {
    return null;
  }
}

export function publishRelease(
  version: string,
  dryRun: boolean,
  trunk: string,
  flow: ReleaseFlow,
  resume: ResumePlan | null = null,
): void {
  // Read-only, so it runs in a dry run too: it decides which checkout line the
  // gitflow transcript shows, and a dry run that prints a different command from
  // the one a real run would execute is worse than no dry run.
  const steps = planRelease(flow, version, trunk, flow === "gitflow" && localBranchExists(trunk), resume);

  for (const step of steps) {
    if (dryRun) {
      process.stdout.write(`[dry-run] ${step.desc}\n`);
      continue;
    }
    const { status, stderr } = run("git", step.args);
    if (status !== 0) {
      throw new Error(`Command failed: ${step.desc}\n${stderr.trim()}`);
    }
  }
}
