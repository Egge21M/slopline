import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/rest";
import type { InvestigationResult } from "../investigation/result-schema.ts";
import type { BugReportV1 } from "../inbox/report-schema.ts";
import type { RepositoryConfig, SloplineConfig } from "../app/config.ts";
import { SloplineError } from "../shared/errors.ts";

export interface IssueSummary { number: number; title: string; state: string; labels: string[]; url: string }
export interface IssueDetail extends IssueSummary { body: string; comments: Array<{ author: string; body: string; createdAt: string }> }
export interface PublishedIssue { number: number; url: string }
export interface GitHubGateway {
  installationToken(): Promise<string>;
  validateAccess(): Promise<void>;
  searchIssues(query: string, state?: "open" | "closed" | "all"): Promise<IssueSummary[]>;
  getIssue(number: number): Promise<IssueDetail | null>;
  findByMarker(marker: string): Promise<PublishedIssue | null>;
  createIssue(title: string, body: string, labels: string[]): Promise<PublishedIssue>;
}

export interface RepositoryRequirements { contents?: "read"; issues?: "write" }
export interface GitHubRuntime {
  validateRepository(repository: RepositoryConfig, requirements: RepositoryRequirements): Promise<{ defaultBranch: string }>;
  forRepository(repository: RepositoryConfig): GitHubGateway;
}

export class GitHubAppRuntime implements GitHubRuntime {
  constructor(private readonly app: SloplineConfig["github"]) {}

  forRepository(repository: RepositoryConfig): GitHubGateway { return new GitHubAppGateway(this.app, repository); }

  async validateRepository(repository: RepositoryConfig, requirements: RepositoryRequirements): Promise<{ defaultBranch: string }> {
    const auth = createAppAuth({ appId: this.app.appId, privateKey: this.app.privateKey });
    const appAuthentication = await auth({ type: "app" });
    const appClient = new Octokit({ auth: appAuthentication.token });
    const installation = await appClient.rest.apps.getInstallation({ installation_id: repository.installationId });
    const permissions = installation.data.permissions as Record<string, string | undefined>;
    if (requirements.contents === "read" && !["read", "write"].includes(permissions.contents ?? "")) {
      throw new SloplineError(`GitHub installation ${repository.installationId} needs contents:read for ${repository.owner}/${repository.name}`, "configuration");
    }
    if (requirements.issues === "write" && permissions.issues !== "write") {
      throw new SloplineError(`GitHub installation ${repository.installationId} needs issues:write for ${repository.owner}/${repository.name}`, "configuration");
    }
    const gateway = this.forRepository(repository);
    const client = new Octokit({ auth: await gateway.installationToken() });
    const response = await client.rest.repos.get({ owner: repository.owner, repo: repository.name });
    if (requirements.issues === "write" && (!response.data.has_issues || response.data.archived)) {
      throw new SloplineError(`GitHub repository ${repository.owner}/${repository.name} must be writable with Issues enabled`, "configuration");
    }
    const defaultBranch = response.data.default_branch;
    if (requirements.contents === "read") {
      const branch = repository.branch ?? defaultBranch;
      if (!branch) throw new SloplineError(`GitHub repository ${repository.owner}/${repository.name} has no default branch`, "configuration");
      await client.rest.repos.getBranch({ owner: repository.owner, repo: repository.name, branch });
    }
    return { defaultBranch };
  }
}

export class GitHubAppGateway implements GitHubGateway {
  private authPromise?: ReturnType<typeof createAppAuth>;
  constructor(private readonly app: SloplineConfig["github"], private readonly repository: RepositoryConfig) {}

  private async auth() {
    if (!this.authPromise) {
      this.authPromise = createAppAuth({ appId: this.app.appId, installationId: this.repository.installationId, privateKey: this.app.privateKey });
    }
    return this.authPromise;
  }
  async installationToken(): Promise<string> { return (await (await this.auth())({ type: "installation" })).token; }
  private async client(): Promise<Octokit> { return new Octokit({ auth: await this.installationToken() }); }
  async validateAccess(): Promise<void> { await (await this.client()).rest.repos.get({ owner: this.repository.owner, repo: this.repository.name }); }
  async searchIssues(query: string, state: "open" | "closed" | "all" = "all"): Promise<IssueSummary[]> {
    const q = buildIssueSearchQuery(this.repository, query, state);
    const response = await (await this.client()).rest.search.issuesAndPullRequests({ q, per_page: 20 });
    return response.data.items.filter((item) => !("pull_request" in item)).map((item) => ({ number: item.number, title: item.title, state: item.state, labels: item.labels.map((l) => typeof l === "string" ? l : l.name ?? ""), url: item.html_url }));
  }
  async getIssue(number: number): Promise<IssueDetail | null> {
    try {
      const octokit = await this.client();
      const issue = await octokit.rest.issues.get({ owner: this.repository.owner, repo: this.repository.name, issue_number: number });
      if (isPullRequestIssuePayload(issue.data)) return null;
      const comments = await octokit.rest.issues.listComments({ owner: this.repository.owner, repo: this.repository.name, issue_number: number, per_page: 100 });
      return { number, title: issue.data.title, state: issue.data.state, labels: issue.data.labels.map((l) => typeof l === "string" ? l : l.name ?? ""), url: issue.data.html_url,
        body: issue.data.body ?? "", comments: comments.data.map((c) => ({ author: c.user?.login ?? "unknown", body: c.body ?? "", createdAt: c.created_at })) };
    } catch (error: any) { if (error?.status === 404) return null; throw error; }
  }
  async findByMarker(marker: string): Promise<PublishedIssue | null> {
    const octokit = await this.client();
    const response = await octokit.rest.issues.listForRepo({ owner: this.repository.owner, repo: this.repository.name, state: "all", sort: "created", direction: "desc", per_page: 100 });
    const exact = response.data.find((item) => !("pull_request" in item) && item.body?.includes(`<!-- ${marker} -->`));
    if (exact) return { number: exact.number, url: exact.html_url };
    const indexed = await octokit.rest.search.issuesAndPullRequests({ q: `"${marker}" repo:${this.repository.owner}/${this.repository.name} is:issue`, per_page: 10 });
    const older = indexed.data.items.find((item) => item.body?.includes(`<!-- ${marker} -->`));
    return older ? { number: older.number, url: older.html_url } : null;
  }
  async createIssue(title: string, body: string, labels: string[]): Promise<PublishedIssue> {
    const octokit = await this.client();
    for (const label of labels) {
      try { await octokit.rest.issues.getLabel({ owner: this.repository.owner, repo: this.repository.name, name: label }); }
      catch (error: any) {
        if (error?.status !== 404) throw error;
        await octokit.rest.issues.createLabel({ owner: this.repository.owner, repo: this.repository.name, name: label, color: "d4c5f9", description: "Created by Slopline for reports needing developer verification" });
      }
    }
    const response = await octokit.rest.issues.create({ owner: this.repository.owner, repo: this.repository.name, title: title.slice(0, 256), body, labels });
    return { number: response.data.number, url: response.data.html_url };
  }
}

export function buildIssueSearchQuery(repository: Pick<RepositoryConfig, "owner" | "name">, query: string,
  state: "open" | "closed" | "all" = "all"): string {
  if (!["open", "closed", "all"].includes(state)) {
    throw new SloplineError("Issue search state must be open, closed, or all", "validation");
  }
  if (/\b(repo|org|user):|\b(?:is|type):(pr|pull-request)\b|\bOR\b/i.test(query)) {
    throw new SloplineError("Issue search cannot override the configured repository or resource type", "validation");
  }
  return `${query.slice(0, 1_000)} repo:${repository.owner}/${repository.name} is:issue${state === "all" ? "" : ` is:${state}`}`;
}

export function issueMarker(reportId: string): string { return `slopline-report:${reportId}`; }

export function renderIssue(report: BugReportV1, result: InvestigationResult, reportId: string, commit: string,
  sourceRepository: { owner: string; name: string }): { title: string; body: string; labels: string[]; marker: string } {
  if (result.disposition !== "create" && result.disposition !== "needs-verification") throw new SloplineError("Suppressed results cannot be rendered as issues", "terminal");
  const marker = issueMarker(reportId);
  const findingLines = result.sourceFindings.map((finding) => {
    const path = finding.path.split("/").map(encodeGitHubPathSegment).join("/");
    const lines = finding.startLine === undefined ? "" : `#L${finding.startLine}${finding.endLine === finding.startLine ? "" : `-L${finding.endLine}`}`;
    const url = `https://github.com/${encodeURIComponent(sourceRepository.owner)}/${encodeURIComponent(sourceRepository.name)}/blob/${encodeURIComponent(commit)}/${path}${lines}`;
    return `- [${escapeMarkdownInline(finding.path)}](${url}) — ${escapeMarkdownInline(finding.observation)}`;
  });
  const findings = boundedFindingLines(findingLines);
  const missing = result.missingInformation.length ? result.missingInformation.map((item) => `- ${item}`).join("\n") : "- None identified";
  const steps = report.reproductionSteps?.length ? report.reproductionSteps.map((step, i) => `${i + 1}. ${step}`).join("\n") : "Not provided.";
  const runtime = JSON.stringify({ app: report.app, environment: report.environment, attachmentReferences: report.attachmentReferences }, null, 2);
  const protectedContent = `## Agent investigation\n\n> Slopline performed static source inspection and did not build, execute, test, or reproduce the application.\n\n### Source Findings\n\n${findings}\n\nInvestigated commit: \`${commit}\`  \nConfidence: ${Math.round(result.confidence * 100)}%\n\n<!-- ${marker} -->`;
  const content = `\n\n### Analysis\n\n${result.summary}\n\n${result.analysis}\n\n### Missing information\n\n${missing}\n\n## User report\n\n${report.description}\n\n### Observed\n\n${report.observedBehavior ?? "Not separately provided."}\n\n### Expected\n\n${report.expectedBehavior ?? "Not separately provided."}\n\n### Reproduction steps\n\n${steps}\n\n### Runtime context\n\n\`\`\`json\n${runtime}\n\`\`\``;
  const limit = 64_000;
  const truncated = protectedContent.length + content.length > limit;
  const notice = "\n\n> The rendered issue was truncated. The complete Accepted Report remains in Slopline's durable store.";
  const body = truncated ? `${protectedContent}${content.slice(0, limit - protectedContent.length - notice.length)}${notice}` : `${protectedContent}${content}`;
  return { title: result.title, body, labels: result.disposition === "needs-verification" ? ["needs-verification"] : [], marker };
}

export function isPullRequestIssuePayload(value: unknown): boolean {
  return typeof value === "object" && value !== null && "pull_request" in value;
}
const markdownPunctuation = new Set("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~");
function escapeMarkdownInline(value: string): string {
  const singleLine = value.replaceAll("\r", "\\r").replaceAll("\n", "\\n");
  return [...singleLine].map((character) => markdownPunctuation.has(character) ? `\\${character}` : character).join("");
}
function encodeGitHubPathSegment(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}
function boundedFindingLines(lines: string[]): string {
  if (!lines.length) return "- No Source Finding could be localized by static inspection.";
  const limit = 48_000; const included: string[] = []; let length = 0;
  for (const line of lines) {
    const addition = line.length + (included.length ? 1 : 0);
    if (length + addition > limit) break;
    included.push(line); length += addition;
  }
  const omitted = lines.length - included.length;
  return `${included.join("\n")}${omitted ? `\n- ${omitted} additional Source Finding${omitted === 1 ? " was" : "s were"} omitted from bounded issue rendering.` : ""}`;
}
