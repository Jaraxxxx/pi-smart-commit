import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execSync } from "node:child_process";

// ---- Helpers ----

function git(args: string, cwd: string): string {
  try {
    return execSync(`git -C "${cwd}" ${args}`, { encoding: "utf-8", stdio: "pipe" }).trim();
  } catch {
    return "";
  }
}

function hasChanges(cwd: string): boolean {
  return !!git("status --porcelain", cwd);
}

function getStagedDiff(cwd: string): string {
  return git("diff --staged --stat", cwd);
}

function getDiffSummary(cwd: string): string {
  // Use staged diff if there is one, else unstaged
  const staged = git("diff --staged --name-only", cwd);
  if (staged) return git("diff --staged --stat", cwd);
  return git("diff --stat", cwd);
}

function hasStaged(cwd: string): boolean {
  return !!git("diff --staged --name-only", cwd);
}

function getBranch(cwd: string): string {
  return git("rev-parse --abbrev-ref HEAD", cwd) || "main";
}

interface DiffSummary {
  files: string[];
  added: number;
  deleted: number;
  stats: string;
}

function parseDiffStat(stat: string, cwd: string): DiffSummary {
  const files: string[] = [];
  let totalAdded = 0;
  let totalDeleted = 0;

  if (!stat) return { files, added: 0, deleted: 0, stats: "" };

  const lines = stat.split("\n");
  for (const line of lines) {
    const parts = line.split("|");
    if (parts.length === 2) {
      files.push(parts[0].trim());
      const changes = parts[1].trim();
      // Parse "1 +" or "10 ++" style
      const plusMatch = changes.match(/(\d+)\s*\+/);
      const minusMatch = changes.match(/(\d+)\s*\-/);
      if (plusMatch) totalAdded += parseInt(plusMatch[1]);
      if (minusMatch) totalDeleted += parseInt(minusMatch[1]);
    }
  }

  return { files, added: totalAdded, deleted: totalDeleted, stats: stat };
}

function classifyChange(files: string[], cwd: string): "feat" | "fix" | "refactor" | "chore" | "docs" | "test" | "style" {
  const patterns: Record<string, RegExp[]> = {
    docs: [/\.md$/, /^docs?\//, /README/, /CHANGELOG/],
    test: [/\.test\./, /\.spec\./, /^tests?\//, /^__tests__\//, /^test\//, /^spec\//],
    style: [/\.css$/, /\.scss$/, /\.less$/, /\.sass$/, /style/, /^\.theme/],
    chore: [/package\.json$/, /\.lock$/, /\.gitignore$/, /^\.github\//, /^\.pi\//, /Dockerfile/, /^scripts?\//, /^ci\//, /^Makefile/],
  };

  for (const f of files) {
    for (const [type, regexes] of Object.entries(patterns)) {
      if (regexes.some((r) => r.test(f))) return type as any;
    }
  }

  // If there's a new file and a modified file, it's likely a feature
  const allStatus = git("status --porcelain", cwd);
  const hasNew = allStatus.split("\n").some((l) => l.startsWith("A") || l.startsWith("?"));
  const hasDeleted = allStatus.split("\n").some((l) => l.startsWith("D"));

  if (hasNew && !hasDeleted) return "feat";
  // If most changes are deletions or small fixes
  const totalLines = (parseDiffStat(getDiffSummary(cwd), cwd).added + parseDiffStat(getDiffSummary(cwd), cwd).deleted);
  const deletions = parseDiffStat(getDiffSummary(cwd), cwd).deleted;
  if (deletions > totalLines * 0.5) return "refactor";

  // Default: if files changed <= 2 and they seem like fixes
  if (files.length <= 2) return "fix";
  return "feat";
}

function summarizeFiles(files: string[]): string {
  if (files.length === 0) return "update files";
  if (files.length === 1) return files[0].split("/").pop() || files[0];
  if (files.length <= 3) return files.map((f) => f.split("/").pop() || f).join(", ");

  // Group by directory
  const dirs: Record<string, number> = {};
  for (const f of files) {
    const d = f.split("/")[0];
    dirs[d] = (dirs[d] || 0) + 1;
  }

  const groups = Object.entries(dirs).sort((a, b) => b[1] - a[1]);
  const top = groups.slice(0, 2).map(([d, n]) => `${d}/ (${n} files)`);
  return top.join(", ");
}

function formatCommitMessage(
  type: string,
  summary: string,
  files: string[],
  cwd: string,
  useSessionContext: boolean,
  sessionHint?: string,
): string {
  const fileSummary = summarizeFiles(files);
  const scope = files.length === 1 ? `(${files[0].split("/").pop()?.replace(/\.[^.]+$/, "") || ""})` : "";

  let header = `${type}${scope}: ${summary}`;
  if (header.length > 72) {
    header = `${type}${scope}: ${summary.slice(0, 68 - type.length - scope.length)}...`;
  }

  const body: string[] = [];
  body.push("");
  body.push(`Changed: ${fileSummary}`);

  if (sessionHint && useSessionContext) {
    body.push(`Context: ${sessionHint.slice(0, 100)}`);
  }

  const diffSummary = getDiffSummary(cwd);
  if (diffSummary) {
    const stats = parseDiffStat(diffSummary, cwd);
    if (stats.added + stats.deleted > 0) {
      body.push(`Changes: +${stats.added} -${stats.deleted}`);
    }
  }

  return [header, ...body].join("\n");
}

function getRecentSessionContext(ctx: any): string {
  try {
    const entries = ctx.sessionManager.getEntries?.() || [];
    // Grab the last 2 user messages for context
    const userMessages = entries
      .filter((e: any) => e.role === "user")
      .slice(-2)
      .map((e: any) =>
        (typeof e.content === "string" ? e.content : e.content?.text || "")
          .replace(/[^\x20-\x7E\s]/g, "") // strip non-ASCII (emoji, etc.)
          .slice(0, 80),
      )
      .filter(Boolean);
    return userMessages.join("; ");
  } catch {
    return "";
  }
}

// ---- Extension ----

export default function (pi: ExtensionAPI) {
  // /commit command
  pi.registerCommand({
    name: "commit",
    description: "Generate and confirm a conventional commit message based on git diff",
    async handler(_args: string[], ctx: any) {
      await quickCommit(ctx);
    },
  });

  // LLM tool: smart_commit
  pi.registerTool({
    name: "smart_commit",
    description:
      "Generate a conventional commit message (feat/fix/refactor/chore/docs/test) from current git diff, stage changes if needed, confirm with user, and commit. Use after completing a coding task.",
    parameters: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "Optional custom commit message override. If not provided, auto-generated from diff and session context.",
        },
        all: {
          type: "boolean",
          description: "Stage all changes (git add -A) before committing. Defaults to true.",
        },
        type: {
          type: "string",
          enum: ["auto", "feat", "fix", "refactor", "chore", "docs", "test", "style"],
          description: "Commit type. 'auto' detects from changed files. Default: auto.",
        },
      },
    },
    async handler(args: any, ctx: any) {
      const cwd = ctx.sessionManager.getCwd();

      if (!hasChanges(cwd)) {
        return "No changes to commit.";
      }

      const stageAll = args.all !== false;
      if (stageAll && !hasStaged(cwd)) {
        git("add -A", cwd);
      }

      if (!hasStaged(cwd)) {
        return "No staged changes. Stage files first with `git add` or call with `all: true`.";
      }

      const diff = parseDiffStat(getDiffSummary(cwd), cwd);
      const commitType = args.type && args.type !== "auto" ? args.type : classifyChange(diff.files, cwd);
      const sessionContext = getRecentSessionContext(ctx);
      const summary = args.message || sessionContext || summarizeFiles(diff.files);

      const message = formatCommitMessage(commitType, summary, diff.files, cwd, !!sessionContext, sessionContext);

      // In PI tool context, we return the message and ask the agent to confirm
      return `Proposed commit:\n\n\`\`\`\n${message}\n\`\`\`\n\nChanged ${diff.files.length} files (+${diff.added} -${diff.deleted}).\n\nAsk user to confirm via /commit or reply "commit it" to proceed.`;
    },
  });

  // Shortcut: Ctrl+K to commit
  pi.registerShortcut("k", { ctrl: true }, (_event: any, ctx: any) => {
    if (!ctx.hasUI) return;
    // Rerun the commit command by calling the handler directly
    quickCommit(ctx);
  });
}

async function quickCommit(ctx: any) {
  const cwd = ctx.sessionManager.getCwd();

  if (!hasStaged(cwd)) {
    const stage = await ctx.ui.confirm(
      "Nothing staged",
      "Stage all changes (git add -A) and commit?",
      { danger: false },
    );
    if (!stage) return;
    git("add -A", cwd);
  }

  if (!hasChanges(cwd)) {
    ctx.ui.notify("No changes to commit", "warning");
    return;
  }

  const diff = parseDiffStat(getDiffSummary(cwd), cwd);
  const type = classifyChange(diff.files, cwd);
  const sessionContext = getRecentSessionContext(ctx);
  const summary = sessionContext || summarizeFiles(diff.files);
  const message = formatCommitMessage(type, summary, diff.files, cwd, !!sessionContext, sessionContext);

  const confirmed = await ctx.ui.confirm("Commit with message?", message, { danger: false });
  if (confirmed) {
    const escaped = message.replace(/"/g, '\\"');
    try {
      git(`commit -m "${escaped.split('\n')[0]}" -m "${escaped.split('\n').slice(1).join('\n').replace(/"/g, '\\"')}"`, cwd);
      ctx.ui.notify(`Committed: ${message.split("\n")[0]}`, "success");
    } catch (e: any) {
      ctx.ui.notify(`Commit failed: ${e.message.slice(0, 100)}`, "error");
    }
  }
}