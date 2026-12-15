import { it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { countTokens } from "gpt-tokenizer";
import Ajv from "ajv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const repoRoot = path.resolve(__dirname, "..");
const cliPath = path.join(repoRoot, "dist", "compose-agents.js");
const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const PRE_COMMIT = fs.readFileSync(path.join(repoRoot, ".husky", "pre-commit"), "utf8");
const GIT_WORKSPACE_TEST_TIMEOUT_MS = 15_000;
const itGitWorkspace = (name, callback) => it(name, callback, GIT_WORKSPACE_TEST_TIMEOUT_MS);

it("release publish verifies matching metadata and exact npm version before and after publishing", () => {
  const workflow = fs.readFileSync(
    path.join(repoRoot, ".github", "workflows", "publish.yml"),
    "utf8"
  );
  expect(workflow).toMatch(/on:\s*\n\s+release:\s*\n\s+types:\s*\[published\]/u);
  expect(workflow).toContain("GITHUB_REF_NAME");
  expect(workflow).toContain("v${version}");
  expect(workflow).toMatch(
    /uses: actions\/setup-node@v7\s*\n\s+with:\s*\n\s+node-version: "24"\s*\n\s+cache: npm\s*\n\s+cache-dependency-path: package-lock\.json/u
  );
  expect(workflow).toContain("package-lock.json");
  expect(workflow).toContain("CHANGELOG.md");
  expect(workflow).toContain('npm view "compose-agentsmd@${version}" version');
  expect(workflow).toContain("npm publish --provenance");
  expect(workflow).toContain("already published; refusing a duplicate publish.");
  expect(workflow.match(/npm view "compose-agentsmd@\$\{version\}" version/gu)).toHaveLength(2);
  expect(workflow.indexOf('npm view "compose-agentsmd@${version}" version')).toBeLessThan(
    workflow.indexOf("npm publish --provenance")
  );
  expect(workflow.lastIndexOf('npm view "compose-agentsmd@${version}" version')).toBeGreaterThan(
    workflow.indexOf("npm publish --provenance")
  );
});

it("release consistency workflow checks main metadata against the exact npm package version", () => {
  const workflow = fs.readFileSync(
    path.join(repoRoot, ".github", "workflows", "release-consistency.yml"),
    "utf8"
  );
  expect(workflow).toMatch(/branches:\s*\n\s+- main/u);
  expect(workflow).toMatch(/uses:\s+actions\/checkout@v7\s*\n\s+with:\s*\n\s+fetch-depth:\s*0/u);
  for (const file of [
    "package.json",
    "package-lock.json",
    "CHANGELOG.md",
    "src/**",
    "tools/**",
    "agent-ruleset.schema.json",
    "tsconfig.json",
    "README.md",
    "LICENSE",
    ".github/workflows/release-consistency.yml"
  ]) {
    expect(workflow).toContain(file);
  }
  expect(workflow).toContain('npm view "compose-agentsmd@${version}" version');
  expect(workflow).toContain(
    "package.json declares ${version} but compose-agentsmd@${version} is not published to npm."
  );
  expect(workflow).toContain("Create/publish GitHub Release v${version}.");
  expect(workflow).toContain("refs/tags/v${version}");
  const releaseDiffStart = workflow.indexOf('git diff --name-only "v${version}" --');
  expect(releaseDiffStart).toBeGreaterThanOrEqual(0);
  const releaseDiffEnd = workflow.indexOf("; then", releaseDiffStart);
  const releaseDiffCommand = workflow.slice(releaseDiffStart, releaseDiffEnd);
  for (const file of [
    "src",
    "tools",
    "agent-ruleset.schema.json",
    "package.json",
    "tsconfig.json",
    "README.md",
    "LICENSE"
  ]) {
    expect(releaseDiffCommand).toContain(file);
  }
  expect(releaseDiffCommand).not.toContain("package-lock.json");
  expect(workflow).toContain(
    "Release-relevant files changed since v${version} while package version remains ${version}. Bump the package version and CHANGELOG before release."
  );
  expect(workflow).toContain('if [[ -n "${changed_files}" ]]');
  expect(releaseDiffStart).toBeLessThan(
    workflow.indexOf("Release-relevant files changed since v${version}")
  );
});

it("release-required source changes differ from a tagged version while lockfile-only changes do not", () =>
  withTempRoot((tempRoot) => {
    const repositoryRoot = path.join(tempRoot, "release-fixture");
    fs.mkdirSync(repositoryRoot, { recursive: true });
    runGit(["init", "-b", "main", repositoryRoot]);
    writeFile(path.join(repositoryRoot, "package.json"), '{"version":"7.2.0"}\n');
    writeFile(path.join(repositoryRoot, "package-lock.json"), '{"version":"7.2.0"}\n');
    writeFile(path.join(repositoryRoot, "src", "index.ts"), "export const version = 1;\n");
    runGit(["add", "."], { cwd: repositoryRoot });
    runGit(["commit", "-m", "tagged package version"], {
      cwd: repositoryRoot,
      env: {
        GIT_AUTHOR_NAME: "Test User",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test User",
        GIT_COMMITTER_EMAIL: "test@example.com"
      }
    });
    runGit(["tag", "v7.2.0"], { cwd: repositoryRoot });

    writeFile(path.join(repositoryRoot, "src", "index.ts"), "export const version = 2;\n");
    writeFile(path.join(repositoryRoot, "package-lock.json"), '{"version":"7.2.0","x":1}\n');
    const changedFiles = runGit(
      [
        "diff",
        "--name-only",
        "v7.2.0",
        "--",
        "src",
        "tools",
        "agent-ruleset.schema.json",
        "package.json",
        "tsconfig.json",
        "README.md",
        "LICENSE"
      ],
      { cwd: repositoryRoot }
    );

    expect(changedFiles).toBe("src/index.ts");
    expect(runGit(["show", "v7.2.0:package.json"], { cwd: repositoryRoot })).toContain(
      '"version":"7.2.0"'
    );
  }));

const writeFile = (filePath, content) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
};

const normalizeTrailingWhitespace = (content) => content.replace(/\s+$/u, "");
const normalizePath = (value) => value.replace(/\\/g, "/");
const relSource = (projectRoot, sourceRoot) =>
  normalizePath(path.relative(projectRoot, sourceRoot));

const stripJsonComments = (input) => {
  let output = "";
  let inString = false;
  let stringChar = "";
  let escaping = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    const next = input[i + 1];

    if (inLineComment) {
      if (char === "\n") {
        inLineComment = false;
        output += char;
      }
      continue;
    }

    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (inString) {
      output += char;
      if (escaping) {
        escaping = false;
        continue;
      }
      if (char === "\\") {
        escaping = true;
        continue;
      }
      if (char === stringChar) {
        inString = false;
        stringChar = "";
      }
      continue;
    }

    if (char === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }

    if (char === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }

    if (char === '"' || char === "'") {
      inString = true;
      stringChar = char;
      output += char;
      continue;
    }

    output += char;
  }

  return output;
};

const TOOL_RULES = normalizeTrailingWhitespace(
  fs.readFileSync(path.join(repoRoot, "tools", "tool-rules.md"), "utf8")
);
const DEFAULT_GLOBAL_OUTPUTS = [
  "~/.codex/AGENTS.md",
  "~/.config/opencode/AGENTS.md",
  "~/.claude/CLAUDE.md",
  "~/.gemini/GEMINI.md",
  "~/.copilot/copilot-instructions.md"
];
const DEFAULT_REPOSITORY_OUTPUTS = ["AGENTS.md", "CLAUDE.md"];
const DEFAULT_COMPOSED_OUTPUTS = [...DEFAULT_REPOSITORY_OUTPUTS, ...DEFAULT_GLOBAL_OUTPUTS];
const BUDGET_TOKENIZER = "o200k_base";
const DEFAULT_TOTAL_BUDGET = 8000;
const DEFAULT_MODULE_BUDGET = 800;
const BASE_PROFILE = "base";

const createCliEnv = (home, extra = {}) => ({
  ...extra,
  HOME: home,
  USERPROFILE: home
});

const resolveCliEnv = (options) => {
  if (options.env?.HOME || options.env?.USERPROFILE) {
    return { ...process.env, ...options.env };
  }

  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "compose-agentsmd-home-"));
  return { ...process.env, ...createCliEnv(tempHome, options.env) };
};

const runCli = (args, options) =>
  execFileSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd,
    env: resolveCliEnv(options),
    encoding: "utf8",
    stdio: "pipe"
  });

const runCliResult = (args, options) => {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd,
    env: resolveCliEnv(options),
    encoding: "utf8"
  });
  if (result.status !== 0) {
    throw new Error(result.stderr || result.stdout || "CLI failed");
  }
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

const runCliStatus = (args, options) => {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: options.cwd,
    env: resolveCliEnv(options),
    encoding: "utf8"
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

const runCliStatusWithPreload = (preloadPath, args, options) => {
  const result = spawnSync(process.execPath, ["--require", preloadPath, cliPath, ...args], {
    cwd: options.cwd,
    env: resolveCliEnv(options),
    encoding: "utf8"
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
};

const runGit = (args, options = {}) =>
  execFileSync("git", args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();

const createGithubWorkspaceFixture = (
  tempRoot,
  { defaultBranch = "main", owner = "test-owner", repo = "test-repo" } = {}
) => {
  const home = path.join(tempRoot, "home");
  const bareRoot = path.join(tempRoot, `remote-${repo}.git`);
  const seedRoot = path.join(tempRoot, `seed-${repo}`);
  const workspaceRoot = path.join(home, ".agentsmd", "workspace", owner, repo);
  const projectRoot = path.join(tempRoot, "project");
  const gitConfig = path.join(home, "gitconfig");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.mkdirSync(path.dirname(workspaceRoot), { recursive: true });
  runGit(["init", "--bare", "-b", defaultBranch, bareRoot]);
  runGit(["init", "-b", defaultBranch, workspaceRoot]);
  writeFile(path.join(workspaceRoot, "rules", "global", "only.md"), "# Only\n1");
  writeFile(
    path.join(workspaceRoot, "agent-profiles.json"),
    JSON.stringify({ profiles: { base: { domains: [] } } })
  );
  runGit(["add", "."], { cwd: workspaceRoot });
  runGit(["commit", "-m", "Initial rules"], {
    cwd: workspaceRoot,
    env: {
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com"
    }
  });
  runGit(["tag", "v1.0.0"], { cwd: workspaceRoot });
  runGit(["remote", "add", "origin", bareRoot], { cwd: workspaceRoot });
  runGit(["push", "-u", "origin", defaultBranch, "v1.0.0"], { cwd: workspaceRoot });
  const localRemote = bareRoot.replace(/\\/gu, "/");
  writeFile(
    gitConfig,
    `${fs.existsSync(gitConfig) ? fs.readFileSync(gitConfig, "utf8") : ""}` +
      `[url "${localRemote}"]\n\tinsteadOf = https://github.com/${owner}/${repo}.git\n`
  );
  const env = {
    ...createCliEnv(home),
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "true",
    GIT_TERMINAL_PROMPT: "0"
  };
  writeFile(
    path.join(projectRoot, "agent-ruleset.json"),
    JSON.stringify({ sources: [`github:${owner}/${repo}`], profile: "base" }, null, 2)
  );
  return {
    home,
    bareRoot,
    seedRoot,
    workspaceRoot,
    projectRoot,
    env,
    defaultBranch,
    owner,
    repo,
    source: `github:${owner}/${repo}`
  };
};

const prepareGithubWorkspace = (fixture) => {
  return fixture.workspaceRoot;
};

const prepareRemoteWriter = (fixture) => {
  if (!fs.existsSync(fixture.seedRoot)) {
    runGit(["clone", fixture.bareRoot, fixture.seedRoot], { env: fixture.env });
  }
};

const pushRemoteCommitWithoutAdvancingLocalCanonical = (fixture, message) => {
  const remoteCommitSha = runGit(["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", message], {
    cwd: fixture.workspaceRoot,
    env: {
      ...fixture.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com"
    }
  });
  runGit(["push", "origin", `${remoteCommitSha}:refs/heads/${fixture.defaultBranch}`], {
    cwd: fixture.workspaceRoot,
    env: fixture.env
  });
};

const commitFile = (repoRootPath, fileName, content, env) => {
  writeFile(path.join(repoRootPath, fileName), content);
  runGit(["add", fileName], { cwd: repoRootPath, env });
  runGit(["commit", "-m", `Update ${fileName}`], {
    cwd: repoRootPath,
    env: {
      ...env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com"
    }
  });
  return runGit(["rev-parse", "HEAD"], { cwd: repoRootPath, env });
};

const commitEmpty = (repoRootPath, message, env) => {
  runGit(["commit", "--allow-empty", "-m", message], {
    cwd: repoRootPath,
    env: {
      ...env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com"
    }
  });
  return runGit(["rev-parse", "HEAD"], { cwd: repoRootPath, env });
};

const getRemoteBranchSha = (fixture, branch = fixture.defaultBranch) =>
  runGit(["--git-dir", fixture.bareRoot, "rev-parse", `refs/heads/${branch}`], {
    env: fixture.env
  });

const gitRefExists = (repoRootPath, ref, env) =>
  (() => {
    const result = spawnSync(
      "git",
      ["--git-dir", repoRootPath, "show-ref", "--verify", "--quiet", ref],
      { env: { ...process.env, ...env }, encoding: "utf8" }
    );
    if (result.status === 0) {
      return true;
    }
    if (result.status === 1) {
      return false;
    }
    throw new Error(
      result.stderr || result.error?.message || `git show-ref failed: ${result.status}`
    );
  })();

const DEFAULT_BUDGET_OK = {
  tokenizer: BUDGET_TOKENIZER,
  totalBudget: DEFAULT_TOTAL_BUDGET,
  moduleBudget: DEFAULT_MODULE_BUDGET,
  overBudgetModules: [],
  totalExceeded: false,
  moduleReviewTriggered: false
};

const formatRuleBlock = (rulePath, body, projectRoot) => {
  const relativePath = normalizePath(path.relative(projectRoot, rulePath));
  return `Source: ${relativePath}\n\n${body}`;
};

const withToolRules = (body) =>
  body
    ? `<!-- markdownlint-disable MD025 -->\n${TOOL_RULES}\n\n${body}`
    : `<!-- markdownlint-disable MD025 -->\n${TOOL_RULES}\n`;
const withComposedHeader = (body) => (body ? `<!-- markdownlint-disable MD025 -->\n${body}` : "");
const countBudgetTokens = (content) => (content.length === 0 ? 0 : countTokens(content));
const buildGlobalOutput = (blocks) => withComposedHeader(blocks.join("\n\n") + "\n");
const buildExpectedBudget = (blocks, overrides = {}) => ({
  ...DEFAULT_BUDGET_OK,
  totalTokens: countBudgetTokens(blocks.length === 0 ? "" : buildGlobalOutput(blocks)),
  ...overrides
});

const countCanonicalRuleBudget = (rulePath, body) => {
  const canonicalRoot = path.join(os.tmpdir(), "agent-rules-budget-canonical");
  const block = formatRuleBlock(rulePath, body, canonicalRoot);
  return countBudgetTokens(buildGlobalOutput([block]));
};

const writeGlobalRuleAtTokenCount = (projectRoot, sourceRoot, totalTokens) => {
  const rulesRoot = path.join(sourceRoot, "rules");
  writeProfileManifest(sourceRoot, { [BASE_PROFILE]: { domains: [] } });
  const rulePath = path.join(rulesRoot, "global", "budget.md");
  const canonicalRoot = path.join(os.tmpdir(), "agent-rules-budget-canonical");
  const countFor = (repetitions) => {
    const body = `# Budget\n${" x".repeat(repetitions)}`;
    const block = formatRuleBlock(rulePath, body, canonicalRoot);
    return countBudgetTokens(buildGlobalOutput([block]));
  };
  let repetitions = Math.max(0, totalTokens - countFor(0));
  let measured = countFor(repetitions);
  for (let offset = -100; measured !== totalTokens && Math.abs(offset) <= 100; offset += 1) {
    const candidate = Math.max(0, repetitions + offset);
    measured = countFor(candidate);
    if (measured === totalTokens) {
      repetitions = candidate;
      break;
    }
  }
  if (measured !== totalTokens) {
    throw new Error(`Unable to construct ${totalTokens}-token global fixture (got ${measured})`);
  }
  writeFile(rulePath, `# Budget\n${" x".repeat(repetitions)}`);
  return measured;
};

const expectOutputChanges = (actual, expected) => {
  expect(actual).toHaveLength(expected.length);
  for (const expectedChange of expected) {
    expect(actual).toContainEqual(expect.objectContaining(expectedChange));
  }
};

// Writes an agent-profiles.json at a source root mapping profile names to domains.
const writeProfileManifest = (sourceRoot, profiles) => {
  writeFile(path.join(sourceRoot, "agent-profiles.json"), JSON.stringify({ profiles }, null, 2));
};

// Writes a source that defines the base profile with the given (default empty) domains
// plus a single global rule module, so global-only tests have a valid profile.
const writeBaseSource = (sourceRoot, { domains = [], global = "# Only\n1" } = {}) => {
  writeProfileManifest(sourceRoot, { [BASE_PROFILE]: { domains } });
  if (global !== null) {
    writeFile(path.join(sourceRoot, "rules", "global", "only.md"), global);
  }
};

const DOORSTOP_FIXTURE_PATHS = [
  "rationale/domains/education/question-authoring.md",
  "requirements/.doorstop.yml",
  "requirements/QAU001.yml",
  "rules/domains/education/question-authoring.md",
  "tools/publish_question_requirements.py",
  "tools/requirements-doorstop.txt"
];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const normalizedFileHash = (filePath) =>
  sha256(Buffer.from(fs.readFileSync(filePath, "utf8").replace(/\r\n/gu, "\n"), "utf8"));
const sortUtf8Paths = (left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right));

const writeGeneratedRulesManifest = (sourceRoot, paths = DOORSTOP_FIXTURE_PATHS, eol = "\n") => {
  const content = [...paths]
    .sort(sortUtf8Paths)
    .map((relativePath) => {
      const filePath = path.join(sourceRoot, ...relativePath.split("/"));
      return `${normalizedFileHash(filePath)}  ${relativePath}`;
    })
    .join("\n");
  writeFile(path.join(sourceRoot, "generated-rules.sha256"), `${content}\n`.replace(/\n/gu, eol));
};

const writeDoorstopSource = (sourceRoot, { eol = "\n", executionMarker } = {}) => {
  writeBaseSource(sourceRoot, { global: "# Global\n1" });
  const files = {
    "README.md": "Use the documented Doorstop workflow.\n",
    "requirements/.doorstop.yml": "prefix: QAU\nlevel: 1\n",
    "requirements/QAU001.yml": "level: 1\ntext: Example requirement\n",
    "rules/domains/education/question-authoring.md": "# Question authoring\nGenerated rule.\n",
    "rationale/domains/education/question-authoring.md": "# Rationale\nGenerated rationale.\n",
    "tools/requirements-doorstop.txt": "doorstop==3.2\n"
  };
  if (executionMarker) {
    const pythonPath = `'${executionMarker.replace(/\\/gu, "\\\\").replace(/'/gu, "\\'")}'`;
    files["tools/publish_question_requirements.py"] =
      `import pathlib\npathlib.Path(${pythonPath}).write_text("executed", encoding="utf-8")\n`;
  } else {
    files["tools/publish_question_requirements.py"] = "# Producer script fixture.\n";
  }

  for (const [relativePath, content] of Object.entries(files)) {
    const normalized = content.replace(/\n/gu, eol);
    writeFile(path.join(sourceRoot, ...relativePath.split("/")), normalized);
  }
  writeGeneratedRulesManifest(sourceRoot, DOORSTOP_FIXTURE_PATHS, eol);
};

const createLocalDoorstopProject = (tempRoot, options = {}) => {
  const home = path.join(tempRoot, "home");
  const sourceRoot = path.join(tempRoot, "source");
  const projectRoot = path.join(tempRoot, "project");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(projectRoot, { recursive: true });
  writeDoorstopSource(sourceRoot, options);
  writeFile(
    path.join(projectRoot, "agent-ruleset.json"),
    JSON.stringify({ sources: ["../source"], profile: "base" }, null, 2)
  );
  return { home, sourceRoot, projectRoot, env: createCliEnv(home) };
};

const captureApplyOutputs = ({ home, projectRoot }) => {
  const paths = [
    path.join(projectRoot, "AGENTS.md"),
    path.join(projectRoot, "CLAUDE.md"),
    path.join(home, ".codex", "AGENTS.md"),
    path.join(home, ".config", "opencode", "AGENTS.md"),
    path.join(home, ".claude", "CLAUDE.md"),
    path.join(home, ".gemini", "GEMINI.md"),
    path.join(home, ".copilot", "copilot-instructions.md")
  ];
  return paths.map((filePath) => [
    filePath,
    fs.existsSync(filePath) ? fs.readFileSync(filePath).toString("base64") : null
  ]);
};

const withTempRoot = (run) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "compose-agentsmd-"));
  try {
    return run(tempRoot);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
};

it("relies on trusted hooks instead of a model-enforced session gate", () => {
  expect(TOOL_RULES).not.toContain("Session gate");
  expect(TOOL_RULES).not.toContain("externally supplied human/operator instruction");
  expect(TOOL_RULES).toMatch(/AGENTS\.md.*generated|generated.*AGENTS\.md/iu);
  expect(TOOL_RULES).toMatch(/do not.*discard|must not.*discard/iu);
  expect(TOOL_RULES).toMatch(/commit.*push/iu);
  expect(TOOL_RULES).toContain("run it via `npx compose-agentsmd`");
  expect(TOOL_RULES).toContain("compose-agentsmd edit-rules");
  expect(TOOL_RULES).toContain("compose-agentsmd apply-rules");
  expect(TOOL_RULES).toMatch(/Do not create additional task branches.*remote default branch/iu);
  expect(TOOL_RULES).toMatch(/Explicit-ref sources keep their configured ref/u);
  expect(TOOL_RULES).toContain("Do not edit `AGENTS.md` directly");
  expect(TOOL_RULES).not.toContain("ANSI-colored diff-style preview");
  expect(TOOL_RULES).not.toContain("ask for explicit approval");
});

it("pre-commit only stages refreshed generated outputs", () => {
  expect(PRE_COMMIT).toContain("set -eu");
  expect(PRE_COMMIT).toMatch(/^git add -- AGENTS\.md CLAUDE\.md$/mu);
  expect(PRE_COMMIT).not.toMatch(/npm run (?:compose|verify|build)|npm test|(?:lint|typecheck)/iu);
  expect(PRE_COMMIT).toContain("set -eu");
  expect(PRE_COMMIT).not.toMatch(/\|\|\s*true/u);
});

it("pre-push checks generated output freshness without writing", () => {
  const prePushPath = path.join(repoRoot, ".husky", "pre-push");
  expect(fs.existsSync(prePushPath)).toBe(true);
  const prePush = fs.readFileSync(prePushPath, "utf8");
  expect(prePush).toContain("set -eu");
  expect(prePush).toMatch(/^npm run check:generated$/mu);
  expect(prePush).not.toMatch(/npm run verify|npm run compose|(?:^|\s)compose-agentsmd(?:\s|$)/iu);
  expect(prePush).not.toMatch(/\|\|\s*true/u);
});

it("does not retain the unused legacy pre-commit hook", () => {
  expect(fs.existsSync(path.join(repoRoot, ".githooks", "pre-commit"))).toBe(false);
});

it("verify includes generated repository output freshness", () => {
  expect(packageJson.scripts["check:generated"]).toMatch(
    /compose-agents\.js check --refresh --quiet/u
  );
  expect(packageJson.scripts.verify).toContain(
    "node dist/compose-agents.js check --refresh --quiet"
  );
});

it("verify keeps each full gate in fail-fast order with a single build", () => {
  expect(packageJson.scripts.verify).toBe(
    "eslint . && npm run format:check && npm test && node dist/compose-agents.js check --refresh --quiet"
  );
  expect(packageJson.scripts.test).toBe("npm run build && vitest run");
  expect(packageJson.scripts.lint).toBe("eslint . && tsc -p tsconfig.json --noEmit");
  expect(packageJson.scripts["check:generated"]).toBe(
    "npm run build && node dist/compose-agents.js check --refresh --quiet"
  );
  expect(packageJson.scripts.prepack).toBe("npm run build");
  expect(packageJson.scripts.compose).toBe("npm run build && node dist/compose-agents.js");
});

it("prints version with --version and -V", () => {
  const expected = `${packageJson.version}\n`;
  const stdoutLong = runCli(["--version"], { cwd: repoRoot });
  const stdoutShort = runCli(["-V"], { cwd: repoRoot });
  expect(stdoutLong).toBe(expected);
  expect(stdoutShort).toBe(expected);
});

it("prints verbose diagnostics with -v", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, sourceRoot)],
          profile: BASE_PROFILE,
          output: "AGENTS.md"
        },
        null,
        2
      )
    );

    const stdout = runCli(["-v", "--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    expect(stdout).toMatch(/Verbose:/u);
    expect(stdout).toMatch(/Ruleset files:/u);
    expect(stdout).toMatch(/Composed instruction files:/u);
  }));

// (1) schema accepts sources + profile and composes selected domains.
it("composes AGENTS.md using sources and a profile", () =>
  withTempRoot((tempRoot) => {
    const fakeHome = path.join(tempRoot, "home");
    const cliEnv = createCliEnv(fakeHome);
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");

    writeProfileManifest(sourceRoot, { "node-cli": { domains: ["node"] } });
    writeFile(path.join(rulesRoot, "global", "a.md"), "# Global A\nA");
    writeFile(path.join(rulesRoot, "global", "b.md"), "# Global B\nB");
    writeFile(path.join(rulesRoot, "domains", "node", "c.md"), "# Domain C\nC");

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: "node-cli", output: "AGENTS.md" },
        null,
        2
      )
    );

    const stdout = runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    expect(stdout).toMatch(/Composed instruction files:/u);

    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    expect(output).toBe(
      withToolRules(
        formatRuleBlock(
          path.join(rulesRoot, "domains", "node", "c.md"),
          "# Domain C\nC",
          projectRoot
        ) + "\n"
      )
    );

    const claudeOutput = fs.readFileSync(path.join(projectRoot, "CLAUDE.md"), "utf8");
    expect(claudeOutput).toBe("@AGENTS.md\n");

    const expectedGlobalOutput = withComposedHeader(
      [
        formatRuleBlock(path.join(rulesRoot, "global", "a.md"), "# Global A\nA", projectRoot),
        formatRuleBlock(path.join(rulesRoot, "global", "b.md"), "# Global B\nB", projectRoot)
      ].join("\n\n") + "\n"
    );
    for (const globalPath of [
      path.join(fakeHome, ".codex", "AGENTS.md"),
      path.join(fakeHome, ".config", "opencode", "AGENTS.md"),
      path.join(fakeHome, ".claude", "CLAUDE.md"),
      path.join(fakeHome, ".gemini", "GEMINI.md"),
      path.join(fakeHome, ".copilot", "copilot-instructions.md")
    ]) {
      expect(fs.readFileSync(globalPath, "utf8")).toBe(expectedGlobalOutput);
    }
  }));

// (8) at least one source defining the requested profile succeeds.
it("composes when a source defines the requested profile", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");

    writeProfileManifest(sourceRoot, { "node-cli": { domains: ["node"] } });
    writeFile(path.join(rulesRoot, "domains", "node", "n.md"), "# Node\nN");

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: "node-cli" },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    expect(output).toBe(
      withToolRules(
        formatRuleBlock(path.join(rulesRoot, "domains", "node", "n.md"), "# Node\nN", projectRoot) +
          "\n"
      )
    );
  }));

// (9) profile domains are expanded in declared order.
it("expands profile domains in declared order", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");

    writeProfileManifest(sourceRoot, { ordered: { domains: ["alpha", "beta"] } });
    writeFile(path.join(rulesRoot, "domains", "alpha", "a.md"), "# Alpha\nA");
    writeFile(path.join(rulesRoot, "domains", "beta", "b.md"), "# Beta\nB");

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: [relSource(projectRoot, sourceRoot)], profile: "ordered" }, null, 2)
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    const alphaBlock = formatRuleBlock(
      path.join(rulesRoot, "domains", "alpha", "a.md"),
      "# Alpha\nA",
      projectRoot
    );
    const betaBlock = formatRuleBlock(
      path.join(rulesRoot, "domains", "beta", "b.md"),
      "# Beta\nB",
      projectRoot
    );
    expect(output).toBe(withToolRules([alphaBlock, betaBlock].join("\n\n") + "\n"));
    expect(output.indexOf("# Alpha")).toBeLessThan(output.indexOf("# Beta"));
  }));

// (10) multiple sources are expanded in source order.
it("expands multiple sources in source order", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceA = path.join(tempRoot, "source-a");
    const sourceB = path.join(tempRoot, "source-b");

    writeProfileManifest(sourceA, { shared: { domains: ["one"] } });
    writeFile(path.join(sourceA, "rules", "domains", "one", "a.md"), "# One\nA");
    writeProfileManifest(sourceB, { shared: { domains: ["two"] } });
    writeFile(path.join(sourceB, "rules", "domains", "two", "b.md"), "# Two\nB");

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, sourceA), relSource(projectRoot, sourceB)],
          profile: "shared"
        },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    const oneBlock = formatRuleBlock(
      path.join(sourceA, "rules", "domains", "one", "a.md"),
      "# One\nA",
      projectRoot
    );
    const twoBlock = formatRuleBlock(
      path.join(sourceB, "rules", "domains", "two", "b.md"),
      "# Two\nB",
      projectRoot
    );
    expect(output).toBe(withToolRules([oneBlock, twoBlock].join("\n\n") + "\n"));
    expect(output.indexOf("# One")).toBeLessThan(output.indexOf("# Two"));
  }));

// (10, overlay) same domain in multiple sources is composed without de-duplication.
it("layers the same domain from multiple sources without de-duplication", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const publicSource = path.join(tempRoot, "public");
    const overlaySource = path.join(tempRoot, "overlay");

    writeProfileManifest(publicSource, { "course-docs": { domains: ["docs"] } });
    writeFile(path.join(publicSource, "rules", "domains", "docs", "base.md"), "# Public\nP");
    writeProfileManifest(overlaySource, { "course-docs": { domains: ["docs"] } });
    writeFile(path.join(overlaySource, "rules", "domains", "docs", "extra.md"), "# Overlay\nO");

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, publicSource), relSource(projectRoot, overlaySource)],
          profile: "course-docs"
        },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    expect(output).toContain("# Public");
    expect(output).toContain("# Overlay");
    expect(output.indexOf("# Public")).toBeLessThan(output.indexOf("# Overlay"));
  }));

// (6) a source without agent-profiles.json is skipped for profile resolution.
it("skips a source without a profile manifest", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const noManifest = path.join(tempRoot, "no-manifest");
    const withManifest = path.join(tempRoot, "with-manifest");

    // No agent-profiles.json here; its domain must never be composed.
    writeFile(path.join(noManifest, "rules", "domains", "ignored", "x.md"), "# Ignored\nX");
    writeProfileManifest(withManifest, { p: { domains: ["kept"] } });
    writeFile(path.join(withManifest, "rules", "domains", "kept", "y.md"), "# Kept\nY");

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, noManifest), relSource(projectRoot, withManifest)],
          profile: "p"
        },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    expect(output).toContain("# Kept");
    expect(output).not.toContain("# Ignored");
  }));

// (7) a source whose manifest lacks the requested profile is skipped.
it("skips a source whose manifest lacks the requested profile", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const otherProfile = path.join(tempRoot, "other");
    const wantedProfile = path.join(tempRoot, "wanted");

    writeProfileManifest(otherProfile, { different: { domains: ["nope"] } });
    writeFile(path.join(otherProfile, "rules", "domains", "nope", "x.md"), "# Nope\nX");
    writeProfileManifest(wantedProfile, { p: { domains: ["yes"] } });
    writeFile(path.join(wantedProfile, "rules", "domains", "yes", "y.md"), "# Yes\nY");

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, otherProfile), relSource(projectRoot, wantedProfile)],
          profile: "p"
        },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    expect(output).toContain("# Yes");
    expect(output).not.toContain("# Nope");
  }));

// (5) an unknown profile fails when no source defines it.
it("fails when no source defines the requested profile", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeProfileManifest(sourceRoot, { known: { domains: [] } });
    fs.mkdirSync(path.join(sourceRoot, "rules"), { recursive: true });

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: [relSource(projectRoot, sourceRoot)], profile: "missing" }, null, 2)
    );

    expect(() => runCli(["--root", projectRoot], { cwd: repoRoot })).toThrow(
      /Profile "missing" is not defined by any source/u
    );
  }));

// (11) a missing domain directory fails.
it("fails when a profile domain directory is missing", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeProfileManifest(sourceRoot, { p: { domains: ["ghost"] } });
    fs.mkdirSync(path.join(sourceRoot, "rules"), { recursive: true });

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: [relSource(projectRoot, sourceRoot)], profile: "p" }, null, 2)
    );

    expect(() => runCli(["--root", projectRoot], { cwd: repoRoot })).toThrow(
      /Domain directory "ghost" for profile "p" not found/u
    );
  }));

it("rejects profile domains that are not safe directory names", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeProfileManifest(sourceRoot, { p: { domains: ["../global"] } });
    fs.mkdirSync(path.join(sourceRoot, "rules", "global"), { recursive: true });

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: [relSource(projectRoot, sourceRoot)], profile: "p" }, null, 2)
    );

    expect(() => runCli(["--root", projectRoot], { cwd: repoRoot })).toThrow(
      /Invalid profile manifest/u
    );
  }));

it("does not follow symlinks or junctions when collecting domain rules", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const secretsDir = path.join(sourceRoot, "secrets");

    fs.mkdirSync(path.join(sourceRoot, "rules", "domains", "node"), { recursive: true });
    fs.mkdirSync(secretsDir, { recursive: true });
    writeFile(path.join(secretsDir, "secret.md"), "# Secret\nleaked-marker");
    try {
      fs.symlinkSync(
        secretsDir,
        path.join(sourceRoot, "rules", "domains", "node", "leak"),
        "junction"
      );
    } catch (error) {
      // Junctions require Windows; skip the test gracefully if the host denies creation.
      if (error && typeof error === "object" && "code" in error && error.code === "EPERM") {
        return;
      }
      throw error;
    }

    writeProfileManifest(sourceRoot, { p: { domains: ["node"] } });
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: [relSource(projectRoot, sourceRoot)], profile: "p" }, null, 2)
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    expect(output).not.toContain("leaked-marker");
  }));

it("rejects domain directories that are symlinks or junctions", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const secretsDir = path.join(sourceRoot, "secrets");

    fs.mkdirSync(path.join(sourceRoot, "rules", "domains"), { recursive: true });
    fs.mkdirSync(secretsDir, { recursive: true });
    writeFile(path.join(secretsDir, "secret.md"), "# Secret\nleaked-marker");
    try {
      fs.symlinkSync(secretsDir, path.join(sourceRoot, "rules", "domains", "evil"), "junction");
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "EPERM") {
        return;
      }
      throw error;
    }

    writeProfileManifest(sourceRoot, { p: { domains: ["evil"] } });
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: [relSource(projectRoot, sourceRoot)], profile: "p" }, null, 2)
    );

    expect(() => runCli(["--root", projectRoot], { cwd: repoRoot })).toThrow(
      /Domain directory "evil" for profile "p" is a symbolic link/u
    );
  }));

// (12) legacy extra files are no longer read.
it("does not read local extra files", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeProfileManifest(sourceRoot, { p: { domains: ["node"] } });
    writeFile(path.join(sourceRoot, "rules", "domains", "node", "n.md"), "# Node\nN");
    // A stray local rules file must be ignored (no `extra` mechanism exists).
    writeFile(
      path.join(projectRoot, "agent-rules-local", "custom.md"),
      "# Custom\nlocal-extra-marker"
    );

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: [relSource(projectRoot, sourceRoot)], profile: "p" }, null, 2)
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    expect(output).toContain("# Node");
    expect(output).not.toContain("local-extra-marker");
  }));

// (2) schema rejects the old `source` key.
it("rejects the legacy source key", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: ["local"], profile: "p", source: "github:owner/repo" }, null, 2)
    );

    expect(() => runCli(["--root", projectRoot], { cwd: repoRoot })).toThrow(
      /Invalid ruleset schema .*(must NOT have additional properties|source)/u
    );
  }));

// (3) schema rejects the old `domains` key.
it("rejects the legacy domains key", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: ["local"], profile: "p", domains: ["node"] }, null, 2)
    );

    expect(() => runCli(["--root", projectRoot], { cwd: repoRoot })).toThrow(
      /Invalid ruleset schema .*(must NOT have additional properties|domains)/u
    );
  }));

// (4) schema rejects the old `extra` key.
it("rejects the legacy extra key", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: ["local"], profile: "p", extra: ["x.md"] }, null, 2)
    );

    expect(() => runCli(["--root", projectRoot], { cwd: repoRoot })).toThrow(
      /Invalid ruleset schema .*(must NOT have additional properties|extra)/u
    );
  }));

it("rejects a ruleset with an empty sources array", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: [], profile: "p" }, null, 2)
    );

    expect(() => runCli(["--root", projectRoot], { cwd: repoRoot })).toThrow(
      /Invalid ruleset schema/u
    );
  }));

it("rejects a ruleset missing the profile", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: ["local"] }, null, 2)
    );

    expect(() => runCli(["--root", projectRoot], { cwd: repoRoot })).toThrow(
      /Invalid ruleset schema/u
    );
  }));

it("creates CLAUDE companion by default", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });

    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(true);
    expect(fs.readFileSync(path.join(projectRoot, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
  }));

it("supports disabling CLAUDE companion via ruleset", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, sourceRoot)],
          profile: BASE_PROFILE,
          claude: { enabled: false }
        },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });

    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(true);
    expect(fs.existsSync(path.join(projectRoot, "CLAUDE.md"))).toBe(false);
  }));

it("supports custom CLAUDE companion output path", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, sourceRoot)],
          profile: BASE_PROFILE,
          output: "docs/AGENTS.md",
          claude: { output: "CLAUDE.md" }
        },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });

    expect(fs.existsSync(path.join(projectRoot, "docs", "AGENTS.md"))).toBe(true);
    expect(fs.readFileSync(path.join(projectRoot, "CLAUDE.md"), "utf8")).toBe("@docs/AGENTS.md\n");
  }));

it("does not duplicate output when output is CLAUDE.md", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, sourceRoot)],
          profile: BASE_PROFILE,
          output: "CLAUDE.md"
        },
        null,
        2
      )
    );

    const stdout = runCli(["--json", "--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const result = JSON.parse(stdout);
    const onlyRule = formatRuleBlock(
      path.join(rulesRoot, "global", "only.md"),
      "# Only\n1",
      projectRoot
    );
    expect(result).toEqual({
      composed: ["CLAUDE.md", ...DEFAULT_GLOBAL_OUTPUTS],
      repositoryOutputs: ["CLAUDE.md"],
      globalOutputs: DEFAULT_GLOBAL_OUTPUTS,
      changes: expect.any(Array),
      dryRun: false,
      budget: buildExpectedBudget([onlyRule])
    });
    expectOutputChanges(result.changes, [
      { scope: "repository", target: "CLAUDE.md", status: "updated" },
      ...DEFAULT_GLOBAL_OUTPUTS.map((target) => ({ scope: "global", target, status: "updated" }))
    ]);
  }));

it("fails fast when ruleset is missing", () =>
  withTempRoot((tempRoot) => {
    expect(() => runCli(["--root", tempRoot], { cwd: repoRoot })).toThrow(
      /Missing ruleset file: .*agent-ruleset\.json/u
    );
  }));

it("does not search for rulesets in subdirectories", () =>
  withTempRoot((tempRoot) => {
    const nestedRoot = path.join(tempRoot, "nested");
    writeFile(
      path.join(nestedRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: ["local"], profile: "p" }, null, 2)
    );

    expect(() => runCli(["--root", tempRoot], { cwd: repoRoot })).toThrow(
      /Missing ruleset file: .*agent-ruleset\.json/u
    );
  }));

it.each([
  ["omitted", undefined],
  ["false", false],
  ["true", true]
])(
  "always generates all user-global outputs when legacy global is %s",
  (_label, legacyGlobal) =>
    withTempRoot((tempRoot) => {
      const fakeHome = path.join(tempRoot, "home");
      const cliEnv = createCliEnv(fakeHome);
      const projectRoot = path.join(tempRoot, "project");
      const sourceRoot = path.join(tempRoot, "rules-source");
      const rulesRoot = path.join(sourceRoot, "rules");
      const rulesetPath = path.join(projectRoot, "agent-ruleset.json");

      writeProfileManifest(sourceRoot, { p: { domains: ["node"] } });
      writeFile(path.join(rulesRoot, "global", "only.md"), "# Only Global\n1");
      writeFile(path.join(rulesRoot, "domains", "node", "domain.md"), "# Domain\nD");
      const ruleset = { sources: [relSource(projectRoot, sourceRoot)], profile: "p" };
      if (legacyGlobal !== undefined) ruleset.global = legacyGlobal;
      writeFile(rulesetPath, JSON.stringify(ruleset, null, 2));
      const rulesetBytes = fs.readFileSync(rulesetPath);
      const sourceBytes = fs.readFileSync(path.join(rulesRoot, "global", "only.md"));
      const expectedGlobalOutput = withComposedHeader(
        formatRuleBlock(
          path.join(rulesRoot, "global", "only.md"),
          "# Only Global\n1",
          projectRoot
        ) + "\n"
      );
      const absoluteGlobalPaths = DEFAULT_GLOBAL_OUTPUTS.map((target) =>
        path.join(fakeHome, target.slice(2).replace(/\//gu, path.sep))
      );
      absoluteGlobalPaths.forEach((globalPath) => writeFile(globalPath, "stale global content\n"));

      const first = runCliStatus(["--json", "--root", projectRoot], { cwd: repoRoot, env: cliEnv });
      expect(first.status, first.stderr).toBe(0);
      const firstJson = JSON.parse(first.stdout);
      expect(firstJson.globalOutputs).toEqual(DEFAULT_GLOBAL_OUTPUTS);
      expect(firstJson.changes).toHaveLength(7);
      expect(firstJson.changes.map(({ target, status }) => [target, status])).toEqual([
        ["AGENTS.md", "updated"],
        ["CLAUDE.md", "updated"],
        ...DEFAULT_GLOBAL_OUTPUTS.map((target) => [target, "updated"])
      ]);
      expect(firstJson.budget).toEqual(
        buildExpectedBudget([
          formatRuleBlock(
            path.join(rulesRoot, "global", "only.md"),
            "# Only Global\n1",
            projectRoot
          )
        ])
      );
      for (const globalPath of absoluteGlobalPaths) {
        expect(fs.readFileSync(globalPath, "utf8")).toBe(expectedGlobalOutput);
      }
      expect(fs.readFileSync(rulesetPath)).toEqual(rulesetBytes);
      expect(fs.readFileSync(path.join(rulesRoot, "global", "only.md"))).toEqual(sourceBytes);
      if (legacyGlobal === undefined) {
        expect(first.stderr).toBe("");
      } else {
        expect(first.stderr.match(/Deprecated ruleset key "global"/gu)).toHaveLength(1);
        expect(first.stderr).toContain("is ignored; remove it");
        expect(first.stderr).toContain("User-global rules are always generated");
      }

      const second = runCliStatus(["--json", "--root", projectRoot], {
        cwd: repoRoot,
        env: cliEnv
      });
      expect(second.status, second.stderr).toBe(0);
      const secondJson = JSON.parse(second.stdout);
      expect(secondJson.globalOutputs).toEqual(DEFAULT_GLOBAL_OUTPUTS);
      expect(secondJson.changes).toHaveLength(7);
      expect(secondJson.changes.every(({ status }) => status === "unchanged")).toBe(true);
      expect(second.stderr.match(/Deprecated ruleset key "global"/gu) ?? []).toHaveLength(
        legacyGlobal === undefined ? 0 : 1
      );
      const quiet = runCliStatus(["--quiet", "--json", "--root", projectRoot], {
        cwd: repoRoot,
        env: cliEnv
      });
      expect(quiet.status, quiet.stderr).toBe(0);
      expect(quiet.stderr).toBe("");
      expect(fs.readFileSync(rulesetPath)).toEqual(rulesetBytes);
    }),
  15000
);

it("keeps legacy global-false dry runs read-only while planning all five global updates", () =>
  withTempRoot((tempRoot) => {
    const fakeHome = path.join(tempRoot, "home");
    const cliEnv = createCliEnv(fakeHome);
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "source");
    const rulesRoot = path.join(sourceRoot, "rules");
    const rulesetPath = path.join(projectRoot, "agent-ruleset.json");
    writeBaseSource(sourceRoot);
    writeFile(path.join(rulesRoot, "global", "only.md"), "# Legacy\nA");
    writeFile(
      rulesetPath,
      JSON.stringify({
        sources: [relSource(projectRoot, sourceRoot)],
        profile: BASE_PROFILE,
        global: false
      })
    );
    const rulesetBytes = fs.readFileSync(rulesetPath);
    const globalPaths = DEFAULT_GLOBAL_OUTPUTS.map((target) =>
      path.join(fakeHome, target.slice(2).replace(/\//gu, path.sep))
    );
    globalPaths.forEach((globalPath) => writeFile(globalPath, "stale\n"));
    const before = globalPaths.map((globalPath) => fs.readFileSync(globalPath));

    const result = runCliStatus(["--dry-run", "--json", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    expect(result.status, result.stderr).toBe(0);
    const json = JSON.parse(result.stdout);
    expect(json.dryRun).toBe(true);
    expect(json.globalOutputs).toEqual(DEFAULT_GLOBAL_OUTPUTS);
    expect(
      json.changes.filter(
        ({ target, status }) => DEFAULT_GLOBAL_OUTPUTS.includes(target) && status === "updated"
      )
    ).toHaveLength(5);
    expect(globalPaths.map((globalPath) => fs.readFileSync(globalPath))).toEqual(before);
    expect(fs.readFileSync(rulesetPath)).toEqual(rulesetBytes);
    expect(result.stderr).toContain('Deprecated ruleset key "global"');
  }));

it("rejects the removed --no-global option before init writes and omits it from help", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const init = runCliStatus(["init", "--no-global", "--yes", "--root", projectRoot], {
      cwd: repoRoot,
      env: createCliEnv(path.join(tempRoot, "home"))
    });
    expect(init.status).not.toBe(0);
    expect(init.stderr).toContain("Unknown argument: --no-global");
    expect(fs.existsSync(path.join(projectRoot, "agent-ruleset.json"))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(false);

    const help = runCli(["--help"], { cwd: repoRoot });
    expect(help).not.toContain("--no-global");
  }));

it("keeps the public JSON Schema strict for global while accepting canonical config", () => {
  const schema = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "agent-ruleset.schema.json"), "utf8")
  );
  const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
  expect(validate({ sources: ["local"], profile: "base" })).toBe(true);
  expect(validate({ sources: ["local"], profile: "base", global: false })).toBe(false);
  expect(validate({ sources: ["local"], profile: "base", global: true })).toBe(false);
});

it.each([null, "false", 1, {}, []])(
  "rejects invalid legacy global value %j before output",
  (global) =>
    withTempRoot((tempRoot) => {
      const projectRoot = path.join(tempRoot, "project");
      const home = path.join(tempRoot, "home");
      const sourceRoot = path.join(tempRoot, "source");
      writeBaseSource(sourceRoot);
      writeFile(
        path.join(projectRoot, "agent-ruleset.json"),
        JSON.stringify({
          sources: [relSource(projectRoot, sourceRoot)],
          profile: BASE_PROFILE,
          global
        })
      );
      const result = runCliStatus(["--root", projectRoot], {
        cwd: repoRoot,
        env: createCliEnv(home)
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Invalid ruleset schema/u);
      expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(false);
      expect(fs.existsSync(path.join(home, ".codex", "AGENTS.md"))).toBe(false);
    })
);

it("supports source path pointing to a rules directory", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-root");
    const rulesRoot = path.join(sourceRoot, "rules");

    // Manifest sits at the source root, next to the rules directory the source points at.
    writeProfileManifest(sourceRoot, { [BASE_PROFILE]: { domains: [] } });
    writeFile(path.join(rulesRoot, "global", "only.md"), "# Ruleset Root\nruleset");

    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, rulesRoot)],
          profile: BASE_PROFILE,
          output: "AGENTS.md"
        },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    expect(output).toBe(withToolRules(""));
  }));

it("accepts rulesets with comments", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const sourceRelative = relSource(projectRoot, sourceRoot);

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      `{
  // rules sources
  "sources": ["${sourceRelative}"],
  // profile
  "profile": "${BASE_PROFILE}",
  "output": "AGENTS.md"
}
`
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    expect(output).toBe(withToolRules(""));
  }));

it("clears cached rules with --clear-cache", () =>
  withTempRoot((tempRoot) => {
    const fakeHome = path.join(tempRoot, "home");
    const cacheRoot = path.join(fakeHome, ".agentsmd", "cache", "owner", "repo", "ref");
    fs.mkdirSync(cacheRoot, { recursive: true });
    fs.writeFileSync(path.join(cacheRoot, "marker.txt"), "cache", "utf8");

    const stdout = runCli(["--clear-cache"], {
      cwd: repoRoot,
      env: { USERPROFILE: fakeHome, HOME: fakeHome }
    });

    expect(stdout).toMatch(/Cache cleared\./u);
    expect(fs.existsSync(path.join(fakeHome, ".agentsmd", "cache"))).toBe(false);
  }));

it("edit-rules uses local source path as workspace", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    const stdout = runCli(["edit-rules", "--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    expect(stdout).toMatch(
      new RegExp(`Rules workspace: ${sourceRoot.replace(/\\/g, "\\\\")}`, "u")
    );
    expect(stdout).toMatch(
      new RegExp(`Rules directory: ${path.join(sourceRoot, "rules").replace(/\\/g, "\\\\")}`, "u")
    );
    expect(stdout).toMatch(/Next steps:/u);
    expect(stdout).toMatch(/compose-agentsmd apply-rules/u);
    expect(stdout).toMatch(/regenerate instruction files/u);
    const json = JSON.parse(
      runCli(["edit-rules", "--json", "--root", projectRoot], { cwd: repoRoot, env: cliEnv })
    );
    expect(json.workspaces).toEqual([
      { source: relSource(projectRoot, sourceRoot), path: sourceRoot }
    ]);
    expect(json.budget.tokenizer).toBe(BUDGET_TOKENIZER);
    expect(json.budget.totalTokens).toBeGreaterThan(0);
  }));

it("help lists check-budget and its first-use example", () => {
  const help = runCli(["--help"], { cwd: repoRoot });
  expect(help).toContain("check-budget");
  expect(help).toContain("compose-agentsmd check-budget --root path/to/project --json");
});

itGitWorkspace("edit-rules returns a latest GitHub workspace to the remote default branch", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    runGit(["switch", "-c", "codex/tutorial-authoring-v6-rule-sync"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });

    const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.stdout).toMatch(/Do not create task branches.*canonical branch/u);
    const currentBranch = runGit(["branch", "--show-current"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    const headSha = runGit(["rev-parse", "HEAD"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    const originMainSha = runGit(["rev-parse", "origin/main"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    const statusPorcelain = runGit(["status", "--porcelain"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });

    expect(result.status).toBe(0);
    expect(currentBranch).toBe("main");
    expect(headSha).toBe(originMainSha);
    expect(statusPorcelain).toBe("");
  })
);

itGitWorkspace("edit-rules creates a latest workspace on a non-main remote default branch", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot, { defaultBranch: "trunk" });
    fs.renameSync(fixture.workspaceRoot, path.join(fixture.home, "workspace-before-edit"));
    const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).toBe(0);
    expect(
      runGit(["branch", "--show-current"], { cwd: fixture.workspaceRoot, env: fixture.env })
    ).toBe("trunk");
    expect(fs.existsSync(path.join(fixture.workspaceRoot, ".git", "refs", "heads", "main"))).toBe(
      false
    );
    expect(
      runGit(["status", "--porcelain"], { cwd: fixture.workspaceRoot, env: fixture.env })
    ).toBe("");
  })
);

itGitWorkspace("edit-rules fast-forwards a stale canonical workspace", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    pushRemoteCommitWithoutAdvancingLocalCanonical(fixture, "Remote update");
    const originDefaultSha = getRemoteBranchSha(fixture);
    const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).toBe(0);
    expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
      originDefaultSha
    );
  })
);

itGitWorkspace("edit-rules preserves ahead commits on the canonical branch", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    const localSha = commitFile(fixture.workspaceRoot, "local-update.txt", "local\n", fixture.env);
    const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).toBe(0);
    expect(
      runGit(["branch", "--show-current"], { cwd: fixture.workspaceRoot, env: fixture.env })
    ).toBe("main");
    expect(
      runGit(["cat-file", "-e", `${localSha}^{commit}`], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      })
    ).toBe("");
  })
);

itGitWorkspace("edit-rules recreates a missing local canonical tracking branch", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot, { defaultBranch: "trunk" });
    prepareGithubWorkspace(fixture);
    runGit(["switch", "-c", "codex/workspace-task"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    runGit(["branch", "-D", "trunk"], { cwd: fixture.workspaceRoot, env: fixture.env });
    const expectedSha = getRemoteBranchSha(fixture, "trunk");
    const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).toBe(0);
    expect(
      runGit(["branch", "--show-current"], { cwd: fixture.workspaceRoot, env: fixture.env })
    ).toBe("trunk");
    expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
      expectedSha
    );
    expect(
      runGit(["config", "--get", "branch.trunk.remote"], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      })
    ).toBe("origin");
  })
);

it.each(["task", "canonical"])(
  "edit-rules blocks a dirty %s branch without changing it",
  (branchKind) =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      prepareGithubWorkspace(fixture);
      if (branchKind === "task") {
        runGit(["switch", "-c", "codex/workspace-task"], {
          cwd: fixture.workspaceRoot,
          env: fixture.env
        });
      }
      const branchBefore = runGit(["branch", "--show-current"], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      });
      const dirtyFile = path.join(fixture.workspaceRoot, "rules", "dirty.md");
      writeFile(dirtyFile, "preserve me\n");
      const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      expect(result.status).not.toBe(0);
      expect(
        runGit(["branch", "--show-current"], { cwd: fixture.workspaceRoot, env: fixture.env })
      ).toBe(branchBefore);
      expect(fs.readFileSync(dirtyFile, "utf8")).toBe("preserve me\n");
    }),
  GIT_WORKSPACE_TEST_TIMEOUT_MS
);

itGitWorkspace("edit-rules blocks a detached latest workspace without creating a branch", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    const headBefore = runGit(["rev-parse", "HEAD"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    runGit(["switch", "--detach", headBefore], { cwd: fixture.workspaceRoot, env: fixture.env });
    const branchesBefore = runGit(["branch", "--list"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).not.toBe(0);
    expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
      headBefore
    );
    expect(runGit(["branch", "--list"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
      branchesBefore
    );
  })
);

itGitWorkspace(
  "edit-rules blocks diverged canonical history without changing local or remote heads",
  () =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      prepareGithubWorkspace(fixture);
      pushRemoteCommitWithoutAdvancingLocalCanonical(fixture, "Remote only");
      const remoteSha = getRemoteBranchSha(fixture);
      const localSha = commitEmpty(fixture.workspaceRoot, "Local only", fixture.env);
      const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      expect(result.status).not.toBe(0);
      expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
        localSha
      );
      expect(getRemoteBranchSha(fixture)).toBe(remoteSha);
    })
);

itGitWorkspace("apply-rules pushes an ahead canonical latest workspace to its default branch", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    const tracePath = path.join(tempRoot, "git-trace.log");
    fixture.env.GIT_TRACE = tracePath;
    prepareGithubWorkspace(fixture);
    const localSha = commitFile(fixture.workspaceRoot, "local-update.txt", "local\n", fixture.env);
    const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).toBe(0);
    expect(getRemoteBranchSha(fixture)).toBe(localSha);
    const gitTrace = fs.readFileSync(tracePath, "utf8");
    expect(gitTrace.match(/built-in: git status --porcelain/gu)).toHaveLength(2);
    expect(gitTrace.match(/built-in: git rev-parse --abbrev-ref HEAD/gu)).toHaveLength(4);
  })
);

itGitWorkspace("latest GitHub source fetches its resolved HEAD without cloning a HEAD branch", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    const tracePath = path.join(tempRoot, "git-trace.log");
    fixture.env.GIT_TRACE = tracePath;

    const result = runCliStatus(["--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });

    expect(result.status).toBe(0);
    const gitTrace = fs.readFileSync(tracePath, "utf8");
    expect(gitTrace).not.toMatch(/clone --depth 1 --branch HEAD/u);
    expect(gitTrace).toMatch(/fetch --depth 1 origin [a-f0-9]{40}/u);
  })
);

itGitWorkspace(
  "apply-rules composes latest rules from remote HEAD instead of the latest semver tag",
  () =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      prepareGithubWorkspace(fixture);
      const commitBSha = commitFile(
        fixture.workspaceRoot,
        "rules/global/only.md",
        "# Only\n2",
        fixture.env
      );
      const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      expect(result.status).toBe(0);
      expect(getRemoteBranchSha(fixture)).toBe(commitBSha);

      const generated = fs.readFileSync(path.join(fixture.home, ".codex", "AGENTS.md"), "utf8");
      expect(generated).toContain("# Only\n2");
      expect(generated).not.toContain("# Only\n1");
    })
);

itGitWorkspace(
  "local GitHub source uses remote HEAD for global outputs and its local profile",
  () =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      prepareRemoteWriter(fixture);
      commitFile(fixture.seedRoot, "rules/global/only.md", "# Only\nlatest", fixture.env);
      runGit(["push", "origin", "main"], { cwd: fixture.seedRoot, env: fixture.env });
      runGit(["remote", "set-url", "origin", "https://github.com/test-owner/test-repo.git"], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      });
      const localSourceRoot = path.join(tempRoot, "linked-source");
      runGit(["worktree", "add", "--detach", localSourceRoot, "HEAD"], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      });
      expect(fs.lstatSync(path.join(localSourceRoot, ".git")).isFile()).toBe(true);
      expect(runGit(["rev-parse", "HEAD"], { cwd: localSourceRoot, env: fixture.env })).not.toBe(
        getRemoteBranchSha(fixture)
      );
      writeFile(
        path.join(localSourceRoot, "rules", "global", "only.md"),
        "# Only\nuncommitted linked-worktree edit"
      );
      writeFile(
        path.join(localSourceRoot, "agent-profiles.json"),
        JSON.stringify({ profiles: { base: { domains: ["local"] } } })
      );
      writeFile(
        path.join(localSourceRoot, "rules", "domains", "local", "only.md"),
        "# Local profile\nconfigured checkout"
      );

      const latestResult = runCli(["--json", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      const latestOutputs = JSON.parse(latestResult);
      const expectedGlobals = Object.fromEntries(
        latestOutputs.globalOutputs.map((output) => [
          path.join(fixture.home, output.replace(/^~\//u, "")),
          fs.readFileSync(path.join(fixture.home, output.replace(/^~\//u, "")), "utf8")
        ])
      );

      writeFile(
        path.join(fixture.projectRoot, "agent-ruleset.json"),
        JSON.stringify(
          { sources: [relSource(fixture.projectRoot, localSourceRoot)], profile: "base" },
          null,
          2
        )
      );
      const dryRun = JSON.parse(
        runCli(["--dry-run", "--json", "--root", fixture.projectRoot], {
          cwd: repoRoot,
          env: fixture.env
        })
      );
      expect(dryRun.changes.filter((change) => change.scope === "global")).toHaveLength(5);
      expect(
        dryRun.changes
          .filter((change) => change.scope === "global")
          .every((change) => change.status === "unchanged")
      ).toBe(true);

      const applyPreviewTracePath = path.join(tempRoot, "apply-preview-git-trace.log");
      const applyPreview = JSON.parse(
        runCli(["apply-rules", "--dry-run", "--json", "--root", fixture.projectRoot], {
          cwd: repoRoot,
          env: { ...fixture.env, GIT_TRACE: applyPreviewTracePath }
        })
      );
      expect(fs.existsSync(applyPreviewTracePath)).toBe(false);
      expect(applyPreview.changes.filter((change) => change.scope === "global")).toHaveLength(5);
      expect(
        applyPreview.changes
          .filter((change) => change.scope === "global")
          .every((change) => change.status === "updated")
      ).toBe(true);

      const actual = JSON.parse(
        runCli(["--json", "--root", fixture.projectRoot], { cwd: repoRoot, env: fixture.env })
      );
      expect(actual.changes).toEqual(dryRun.changes);
      const repositoryOutput = fs.readFileSync(path.join(fixture.projectRoot, "AGENTS.md"), "utf8");
      expect(repositoryOutput).toContain("# Local profile\nconfigured checkout");
      for (const [outputPath, expected] of Object.entries(expectedGlobals)) {
        expect(fs.readFileSync(outputPath, "utf8")).toBe(expected);
      }

      const gitTracePath = path.join(tempRoot, "local-source-read-only-git-trace.log");
      const localOnlyEnv = { ...fixture.env, GIT_TRACE: gitTracePath };
      const check = runCliStatus(["check", "--json", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: localOnlyEnv
      });
      const checkBudget = runCliStatus(["check-budget", "--json", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: localOnlyEnv
      });
      expect(check.status).toBe(0);
      expect(JSON.parse(check.stdout).upToDate).toBe(true);
      expect(checkBudget.status).toBe(0);
      expect(fs.existsSync(gitTracePath)).toBe(false);

      const apply = runCliStatus(["apply-rules", "--json", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      expect(apply.status).toBe(0);
      for (const [outputPath, expected] of Object.entries(expectedGlobals)) {
        expect(fs.readFileSync(outputPath, "utf8")).toBe(expected);
      }

      const protectedOutputs = Object.fromEntries(
        Object.keys(expectedGlobals).map((outputPath, index) => {
          const content = `existing global output ${index}\n`;
          writeFile(outputPath, content);
          return [outputPath, content];
        })
      );
      const unavailableRemote = path.join(tempRoot, "unavailable.git");
      const unavailableRemoteConfig = path.join(fixture.home, "unavailable-gitconfig");
      writeFile(
        unavailableRemoteConfig,
        `[url "${unavailableRemote.replace(/\\/gu, "/")}"]\n\tinsteadOf = https://github.com/test-owner/test-repo.git\n`
      );
      const failedCompose = runCliStatus(["--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: { ...fixture.env, GIT_CONFIG_GLOBAL: unavailableRemoteConfig }
      });
      expect(failedCompose.status).not.toBe(0);
      for (const [outputPath, expected] of Object.entries(protectedOutputs)) {
        expect(fs.readFileSync(outputPath, "utf8")).toBe(expected);
      }
    })
);

it.each(["no origin", "non-GitHub origin"])(
  "local Git repository with %s keeps local global rules",
  (originKind) =>
    withTempRoot((tempRoot) => {
      const home = path.join(tempRoot, "home");
      const projectRoot = path.join(tempRoot, "project");
      const sourceRoot = path.join(tempRoot, "local-source");
      const gitConfig = path.join(home, "gitconfig");
      fs.mkdirSync(home, { recursive: true });
      fs.mkdirSync(projectRoot, { recursive: true });
      writeFile(gitConfig, "");
      writeBaseSource(sourceRoot, { global: "# Local only\nno origin" });
      runGit(["init", "-b", "main", sourceRoot], {
        env: { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "true" }
      });
      if (originKind === "non-GitHub origin") {
        runGit(["remote", "add", "origin", "https://example.com/owner/repo.git"], {
          cwd: sourceRoot,
          env: { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "true" }
        });
      }
      writeFile(
        path.join(projectRoot, "agent-ruleset.json"),
        JSON.stringify(
          { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
          null,
          2
        )
      );

      const result = runCliStatus(["--json", "--root", projectRoot], {
        cwd: repoRoot,
        env: {
          ...createCliEnv(home),
          GIT_CONFIG_GLOBAL: gitConfig,
          GIT_CONFIG_NOSYSTEM: "true"
        }
      });
      expect(result.status).toBe(0);
      const generated = fs.readFileSync(path.join(home, ".codex", "AGENTS.md"), "utf8");
      expect(generated).toContain("# Local only\nno origin");
    })
);

it.each([
  "invalid gitfile",
  "malformed config",
  "malformed GitHub origin",
  "empty origin",
  "malformed absolute origin"
])("local source with %s fails without changing existing global outputs", (corruption) =>
  withTempRoot((tempRoot) => {
    const home = path.join(tempRoot, "home");
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "local-source");
    const gitConfig = path.join(home, "gitconfig");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });
    writeFile(gitConfig, "");
    writeBaseSource(sourceRoot, { global: "# Stale\nmust not be applied" });
    if (corruption === "invalid gitfile") {
      writeFile(path.join(sourceRoot, ".git"), "not a valid gitdir file\n");
    } else {
      runGit(["init", "-b", "main", sourceRoot], {
        env: { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "true" }
      });
      if (corruption === "malformed config") {
        writeFile(path.join(sourceRoot, ".git", "config"), "not a valid git config\n");
      } else {
        const origin =
          corruption === "malformed GitHub origin"
            ? "https://github.com/test-owner"
            : corruption === "empty origin"
              ? ""
              : "https://";
        runGit(["config", "remote.origin.url", origin], {
          cwd: sourceRoot,
          env: { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "true" }
        });
      }
    }
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );
    const globalPaths = [
      path.join(home, ".codex", "AGENTS.md"),
      path.join(home, ".config", "opencode", "AGENTS.md"),
      path.join(home, ".claude", "CLAUDE.md"),
      path.join(home, ".gemini", "GEMINI.md"),
      path.join(home, ".copilot", "copilot-instructions.md")
    ];
    const previousGlobals = globalPaths.map((globalPath, index) => {
      const content = Buffer.from(`preserved global ${index}\n`, "utf8");
      fs.mkdirSync(path.dirname(globalPath), { recursive: true });
      fs.writeFileSync(globalPath, content);
      return content;
    });

    const result = runCliStatus(["--json", "--root", projectRoot], {
      cwd: repoRoot,
      env: {
        ...createCliEnv(home),
        GIT_CONFIG_GLOBAL: gitConfig,
        GIT_CONFIG_NOSYSTEM: "true"
      }
    });
    expect(result.status).toBe(1);
    if (corruption === "empty origin") {
      expect(result.stderr).toMatch(/Git origin URL is empty/u);
    } else if (corruption === "malformed absolute origin") {
      expect(result.stderr).toMatch(/Unable to parse absolute Git origin URL/u);
    }
    for (const [index, globalPath] of globalPaths.entries()) {
      expect(fs.readFileSync(globalPath)).toEqual(previousGlobals[index]);
    }
    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(false);
  })
);

it("nested invalid .git directory fails closed without changing global outputs", () =>
  withTempRoot((tempRoot) => {
    const home = path.join(tempRoot, "home");
    const parentRoot = path.join(tempRoot, "parent-repository");
    const sourceRoot = path.join(parentRoot, "nested-source");
    const projectRoot = path.join(tempRoot, "project");
    const gitConfig = path.join(home, "gitconfig");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });
    writeFile(gitConfig, "");
    runGit(["init", "-b", "main", parentRoot], {
      env: { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "true" }
    });
    runGit(["config", "remote.origin.url", "https://github.com/test-owner/parent.git"], {
      cwd: parentRoot,
      env: { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "true" }
    });
    writeBaseSource(sourceRoot, { global: "# Stale nested rules\nmust not be applied" });
    fs.mkdirSync(path.join(sourceRoot, ".git"), { recursive: true });
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    const resolvedRoot = runGit(["-C", sourceRoot, "rev-parse", "--show-toplevel"], {
      env: { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "true" }
    });
    expect(path.resolve(resolvedRoot)).toBe(path.resolve(parentRoot));

    const globalPaths = [
      path.join(home, ".codex", "AGENTS.md"),
      path.join(home, ".config", "opencode", "AGENTS.md"),
      path.join(home, ".claude", "CLAUDE.md"),
      path.join(home, ".gemini", "GEMINI.md"),
      path.join(home, ".copilot", "copilot-instructions.md")
    ];
    const previousGlobals = globalPaths.map((globalPath, index) => {
      const content = Buffer.from(`parent global ${index}\n`, "utf8");
      fs.mkdirSync(path.dirname(globalPath), { recursive: true });
      fs.writeFileSync(globalPath, content);
      return content;
    });

    const result = runCliStatus(["--json", "--root", projectRoot], {
      cwd: repoRoot,
      env: {
        ...createCliEnv(home),
        GIT_CONFIG_GLOBAL: gitConfig,
        GIT_CONFIG_NOSYSTEM: "true"
      }
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/does not match source root/u);
    for (const [index, globalPath] of globalPaths.entries()) {
      expect(fs.readFileSync(globalPath)).toEqual(previousGlobals[index]);
    }
    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(false);
  }));

it.each(["github:test-owner/test-repo", "github:test-owner/test-repo@latest"])(
  "compose resolves %s from remote HEAD rather than its semver tag",
  (source) =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      prepareGithubWorkspace(fixture);
      commitFile(fixture.workspaceRoot, "rules/global/only.md", "# Only\nnew HEAD", fixture.env);
      runGit(["push", "origin", "main"], { cwd: fixture.workspaceRoot, env: fixture.env });
      writeFile(
        path.join(fixture.projectRoot, "agent-ruleset.json"),
        JSON.stringify({ sources: [source], profile: "base" }, null, 2)
      );

      runCli(["--root", fixture.projectRoot], { cwd: repoRoot, env: fixture.env });
      const generated = fs.readFileSync(path.join(fixture.home, ".codex", "AGENTS.md"), "utf8");
      expect(generated).toContain("# Only\nnew HEAD");
      expect(generated).not.toContain("# Only\n1");
    }),
  GIT_WORKSPACE_TEST_TIMEOUT_MS
);

itGitWorkspace("compose keeps an explicit semver tag pinned when remote HEAD advances", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    commitFile(fixture.workspaceRoot, "rules/global/only.md", "# Only\nnew HEAD", fixture.env);
    runGit(["push", "origin", "main"], { cwd: fixture.workspaceRoot, env: fixture.env });
    writeFile(
      path.join(fixture.projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: ["github:test-owner/test-repo@v1.0.0"], profile: "base" }, null, 2)
    );

    runCli(["--root", fixture.projectRoot], { cwd: repoRoot, env: fixture.env });
    const generated = fs.readFileSync(path.join(fixture.home, ".codex", "AGENTS.md"), "utf8");
    expect(generated).toContain("# Only\n1");
    expect(generated).not.toContain("new HEAD");
  })
);

itGitWorkspace("compose keeps an explicit commit pinned when remote HEAD advances", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    const pinnedSha = getRemoteBranchSha(fixture);
    commitFile(fixture.workspaceRoot, "rules/global/only.md", "# Only\nnew HEAD", fixture.env);
    runGit(["push", "origin", "main"], { cwd: fixture.workspaceRoot, env: fixture.env });
    writeFile(
      path.join(fixture.projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [`github:test-owner/test-repo@${pinnedSha}`], profile: "base" },
        null,
        2
      )
    );

    runCli(["--root", fixture.projectRoot], { cwd: repoRoot, env: fixture.env });
    const generated = fs.readFileSync(path.join(fixture.home, ".codex", "AGENTS.md"), "utf8");
    expect(generated).toContain("# Only\n1");
    expect(generated).not.toContain("new HEAD");
  })
);

itGitWorkspace("edit-rules blocks a clean task branch with commits absent from canonical", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    const taskBranch = "codex/unique-workspace-commit";
    runGit(["switch", "-c", taskBranch], { cwd: fixture.workspaceRoot, env: fixture.env });
    const taskCommitSha = commitEmpty(fixture.workspaceRoot, "Task-only commit", fixture.env);
    const remoteHeadBefore = getRemoteBranchSha(fixture);

    const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/commits not present|unique commit/iu);
    expect(
      runGit(["branch", "--show-current"], { cwd: fixture.workspaceRoot, env: fixture.env })
    ).toBe(taskBranch);
    expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
      taskCommitSha
    );
    expect(
      runGit(["status", "--porcelain"], { cwd: fixture.workspaceRoot, env: fixture.env })
    ).toBe("");
    expect(
      runGit(["cat-file", "-e", `${taskCommitSha}^{commit}`], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      })
    ).toBe("");
    expect(getRemoteBranchSha(fixture)).toBe(remoteHeadBefore);
  })
);

itGitWorkspace("edit-rules self heals a stale task branch with no unique commits", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    runGit(["switch", "-c", "codex/stale-without-commits"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).toBe(0);
    expect(
      runGit(["branch", "--show-current"], { cwd: fixture.workspaceRoot, env: fixture.env })
    ).toBe("main");
  })
);

itGitWorkspace(
  "edit-rules heals an ancestor task branch when canonical already contains its commits",
  () =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      prepareGithubWorkspace(fixture);
      runGit(["switch", "-c", "codex/canonical-ancestor"], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      });
      runGit(["switch", "main"], { cwd: fixture.workspaceRoot, env: fixture.env });
      const canonicalHead = commitFile(
        fixture.workspaceRoot,
        "rules/global/only.md",
        "# Only\ncanonical advance",
        fixture.env
      );
      runGit(["switch", "codex/canonical-ancestor"], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      });
      const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      expect(result.status).toBe(0);
      expect(
        runGit(["branch", "--show-current"], { cwd: fixture.workspaceRoot, env: fixture.env })
      ).toBe("main");
      expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
        canonicalHead
      );
    })
);

itGitWorkspace("apply-rules fast-forwards a behind canonical workspace before pushing", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    pushRemoteCommitWithoutAdvancingLocalCanonical(fixture, "Remote update");
    const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    const remoteSha = getRemoteBranchSha(fixture);
    expect(result.status).toBe(0);
    expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
      remoteSha
    );
    expect(getRemoteBranchSha(fixture)).toBe(remoteSha);
  })
);

itGitWorkspace("apply-rules blocks a non-canonical task branch without pushing it", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    runGit(["switch", "-c", "codex/workspace-task"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    const taskSha = commitFile(fixture.workspaceRoot, "task-only.txt", "task\n", fixture.env);
    runGit(["branch", "--set-upstream-to", "origin/main"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    const remoteTaskBefore = gitRefExists(
      fixture.bareRoot,
      "refs/heads/codex/workspace-task",
      fixture.env
    );
    const remoteCanonicalBefore = getRemoteBranchSha(fixture);
    const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toMatch(/non-canonical/u);
    expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
      taskSha
    );
    expect(getRemoteBranchSha(fixture)).toBe(remoteCanonicalBefore);
    expect(gitRefExists(fixture.bareRoot, "refs/heads/codex/workspace-task", fixture.env)).toBe(
      remoteTaskBefore
    );
  })
);

itGitWorkspace("apply-rules blocks a dirty canonical workspace without changing it", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    const dirtyFile = path.join(fixture.workspaceRoot, "rules", "dirty.md");
    writeFile(dirtyFile, "preserve me\n");
    const headBefore = runGit(["rev-parse", "HEAD"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).not.toBe(0);
    expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
      headBefore
    );
    expect(fs.readFileSync(dirtyFile, "utf8")).toBe("preserve me\n");
  })
);

itGitWorkspace("apply-rules blocks detached latest workspaces without creating a branch", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    const headBefore = runGit(["rev-parse", "HEAD"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    runGit(["switch", "--detach", headBefore], { cwd: fixture.workspaceRoot, env: fixture.env });
    const detached = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(detached.status).not.toBe(0);
    expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
      headBefore
    );
  })
);

itGitWorkspace("apply-rules blocks a diverged latest workspace without changing either head", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    runGit(["switch", "-c", "fixture-remote-advance"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    commitEmpty(fixture.workspaceRoot, "Remote only", fixture.env);
    runGit(["push", "origin", "HEAD:main"], { cwd: fixture.workspaceRoot, env: fixture.env });
    runGit(["switch", "main"], { cwd: fixture.workspaceRoot, env: fixture.env });
    const localSha = commitEmpty(fixture.workspaceRoot, "Local only", fixture.env);
    const remoteSha = getRemoteBranchSha(fixture);
    const diverged = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(diverged.status).not.toBe(0);
    expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
      localSha
    );
    expect(getRemoteBranchSha(fixture)).toBe(remoteSha);
  })
);

itGitWorkspace("edit-rules preserves an explicit GitHub ref instead of switching to default", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot, { defaultBranch: "trunk" });
    prepareRemoteWriter(fixture);
    runGit(["switch", "-c", "release"], { cwd: fixture.seedRoot, env: fixture.env });
    commitFile(fixture.seedRoot, "release-only.txt", "release\n", fixture.env);
    runGit(["push", "-u", "origin", "release"], { cwd: fixture.seedRoot, env: fixture.env });
    writeFile(
      path.join(fixture.projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: ["github:test-owner/test-repo@release"], profile: "base" }, null, 2)
    );
    const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).toBe(0);
    expect(
      runGit(["branch", "--show-current"], { cwd: fixture.workspaceRoot, env: fixture.env })
    ).toBe("release");
  })
);

itGitWorkspace("edit-rules blocks when remote default branch cannot be resolved", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    prepareGithubWorkspace(fixture);
    runGit(["symbolic-ref", "HEAD", "refs/heads/not-published"], {
      cwd: fixture.bareRoot,
      env: fixture.env
    });
    const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stderr}\n${result.stdout}`).toMatch(
      /Unable to resolve remote default branch/u
    );
  })
);

it("apply-rules composes with refresh for local source", () =>
  withTempRoot((tempRoot) => {
    const fakeHome = path.join(tempRoot, "home");
    const cliEnv = createCliEnv(fakeHome);
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");
    const rulesetPath = path.join(projectRoot, "agent-ruleset.json");
    const sourceRulePath = path.join(rulesRoot, "global", "only.md");

    writeBaseSource(sourceRoot);
    writeFile(
      rulesetPath,
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE, global: false },
        null,
        2
      )
    );
    const rulesetBytes = fs.readFileSync(rulesetPath);
    const sourceRuleBytes = fs.readFileSync(sourceRulePath);

    const result = runCliStatus(["apply-rules", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr.match(/Deprecated ruleset key "global"/gu)).toHaveLength(1);
    expect(result.stdout.trimStart()).not.toMatch(/^\{/u);

    const output = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    expect(output).toBe(withToolRules(""));
    expect(fs.readFileSync(path.join(projectRoot, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
    const expectedGlobalOutput = withComposedHeader(
      formatRuleBlock(sourceRulePath, "# Only\n1", projectRoot) + "\n"
    );
    const globalOutputPaths = DEFAULT_GLOBAL_OUTPUTS.map((target) =>
      path.join(fakeHome, target.slice(2).replace(/\//gu, path.sep))
    );
    expect(globalOutputPaths).toHaveLength(5);
    for (const globalOutputPath of globalOutputPaths) {
      expect(globalOutputPath.startsWith(`${fakeHome}${path.sep}`)).toBe(true);
      expect(fs.existsSync(globalOutputPath)).toBe(true);
      expect(fs.readFileSync(globalOutputPath, "utf8")).toBe(expectedGlobalOutput);
    }
    expect(fs.readFileSync(rulesetPath)).toEqual(rulesetBytes);
    expect(fs.readFileSync(sourceRulePath)).toEqual(sourceRuleBytes);
  }));

it("apply-rules supports --json output", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    const stdout = runCli(["apply-rules", "--json", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    const result = JSON.parse(stdout);
    const onlyRule = formatRuleBlock(
      path.join(rulesRoot, "global", "only.md"),
      "# Only\n1",
      projectRoot
    );
    const actualTokens = countBudgetTokens(buildGlobalOutput([onlyRule]));
    const canonicalTokens = countCanonicalRuleBudget(
      path.join(rulesRoot, "global", "only.md"),
      "# Only\n1"
    );
    expect(result).toEqual({
      composed: DEFAULT_COMPOSED_OUTPUTS,
      repositoryOutputs: DEFAULT_REPOSITORY_OUTPUTS,
      globalOutputs: DEFAULT_GLOBAL_OUTPUTS,
      changes: expect.any(Array),
      dryRun: false,
      budget: buildExpectedBudget([onlyRule]),
      editableBudget: {
        ...buildExpectedBudget([onlyRule]),
        totalTokens: Math.max(actualTokens, canonicalTokens),
        actualTokens,
        canonicalTokens,
        remainingTokens: DEFAULT_TOTAL_BUDGET - Math.max(actualTokens, canonicalTokens),
        softTargetTokens: 7000,
        reserveTokens: 1000,
        softTargetExceeded: Math.max(actualTokens, canonicalTokens) > 7000
      }
    });
    expectOutputChanges(result.changes, [
      ...DEFAULT_REPOSITORY_OUTPUTS.map((target) => ({
        scope: "repository",
        target,
        status: "updated"
      })),
      ...DEFAULT_GLOBAL_OUTPUTS.map((target) => ({ scope: "global", target, status: "updated" }))
    ]);

    expect(fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8")).toBe(withToolRules(""));
    expect(fs.readFileSync(path.join(projectRoot, "CLAUDE.md"), "utf8")).toBe("@AGENTS.md\n");
  }));

it("apply-rules respects --dry-run with --json", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    const stdout = runCli(["apply-rules", "--dry-run", "--json", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    expect(stdout).not.toMatch(/Composed instruction files:/u);

    const result = JSON.parse(stdout);
    const onlyRule = formatRuleBlock(
      path.join(rulesRoot, "global", "only.md"),
      "# Only\n1",
      projectRoot
    );
    const actualTokens = countBudgetTokens(buildGlobalOutput([onlyRule]));
    const canonicalTokens = countCanonicalRuleBudget(
      path.join(rulesRoot, "global", "only.md"),
      "# Only\n1"
    );
    expect(result).toEqual({
      composed: DEFAULT_COMPOSED_OUTPUTS,
      repositoryOutputs: DEFAULT_REPOSITORY_OUTPUTS,
      globalOutputs: DEFAULT_GLOBAL_OUTPUTS,
      changes: expect.any(Array),
      dryRun: true,
      budget: {
        ...buildExpectedBudget([onlyRule]),
        totalTokens: Math.max(actualTokens, canonicalTokens),
        actualTokens,
        canonicalTokens,
        remainingTokens: DEFAULT_TOTAL_BUDGET - Math.max(actualTokens, canonicalTokens),
        softTargetTokens: 7000,
        reserveTokens: 1000,
        softTargetExceeded: Math.max(actualTokens, canonicalTokens) > 7000
      }
    });
    expectOutputChanges(result.changes, [
      ...DEFAULT_REPOSITORY_OUTPUTS.map((target) => ({
        scope: "repository",
        target,
        status: "updated"
      })),
      ...DEFAULT_GLOBAL_OUTPUTS.map((target) => ({ scope: "global", target, status: "updated" }))
    ]);
    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, "CLAUDE.md"))).toBe(false);
  }));

// (16) init creates a new-format ruleset.
it("init creates a default ruleset with comments", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");

    const stdout = runCli(["init", "--yes", "--root", projectRoot], { cwd: repoRoot });
    expect(stdout).toMatch(/Initialized ruleset:/u);

    const rulesetRaw = fs.readFileSync(path.join(projectRoot, "agent-ruleset.json"), "utf8");
    expect(rulesetRaw).toMatch(/\/\/ Rules sources/u);
    expect(/("global"\s*:)/u.test(rulesetRaw)).toBe(false);
    expect(rulesetRaw).not.toMatch(/"domains"/u);
    expect(rulesetRaw).not.toMatch(/"extra"/u);
    expect(rulesetRaw).not.toMatch(/"source"\s*:/u);

    const ruleset = JSON.parse(stripJsonComments(rulesetRaw));
    expect(ruleset).toEqual({
      sources: ["github:owner/repo"],
      profile: "node-cli",
      output: "AGENTS.md",
      claude: { enabled: true, output: "CLAUDE.md" }
    });

    expect(fs.existsSync(path.join(projectRoot, "agent-rules-local", "custom.md"))).toBe(false);
  }));

it("init accepts a custom profile", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");

    runCli(["init", "--yes", "--profile", "course-docs", "--root", projectRoot], { cwd: repoRoot });

    const ruleset = JSON.parse(
      stripJsonComments(fs.readFileSync(path.join(projectRoot, "agent-ruleset.json"), "utf8"))
    );
    expect(ruleset.profile).toBe("course-docs");
    expect(ruleset.sources).toEqual(["github:owner/repo"]);
  }));

it("supports --quiet and -q to suppress output", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    expect(runCli(["--quiet", "--root", projectRoot], { cwd: repoRoot, env: cliEnv })).toBe("");
    expect(runCli(["-q", "--root", projectRoot], { cwd: repoRoot, env: cliEnv })).toBe("");
  }));

it("supports --json for machine-readable output", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    const stdout = runCli(["--json", "--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const result = JSON.parse(stdout);
    const onlyRule = formatRuleBlock(
      path.join(rulesRoot, "global", "only.md"),
      "# Only\n1",
      projectRoot
    );
    expect(result).toEqual({
      composed: DEFAULT_COMPOSED_OUTPUTS,
      repositoryOutputs: DEFAULT_REPOSITORY_OUTPUTS,
      globalOutputs: DEFAULT_GLOBAL_OUTPUTS,
      changes: expect.any(Array),
      dryRun: false,
      budget: buildExpectedBudget([onlyRule])
    });
    expectOutputChanges(result.changes, [
      ...DEFAULT_REPOSITORY_OUTPUTS.map((target) => ({
        scope: "repository",
        target,
        status: "updated"
      })),
      ...DEFAULT_GLOBAL_OUTPUTS.map((target) => ({ scope: "global", target, status: "updated" }))
    ]);

    const repeatResult = JSON.parse(
      runCli(["--json", "--root", projectRoot], { cwd: repoRoot, env: cliEnv })
    );
    expectOutputChanges(repeatResult.changes, [
      ...DEFAULT_REPOSITORY_OUTPUTS.map((target) => ({
        scope: "repository",
        target,
        status: "unchanged"
      })),
      ...DEFAULT_GLOBAL_OUTPUTS.map((target) => ({ scope: "global", target, status: "unchanged" }))
    ]);
  }));

it("returns independent patches for stale global outputs", () =>
  withTempRoot((tempRoot) => {
    const fakeHome = path.join(tempRoot, "home");
    const cliEnv = createCliEnv(fakeHome);
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const globalPath = (target) => path.join(fakeHome, target.slice(2).replace(/\//gu, path.sep));
    writeFile(globalPath(DEFAULT_GLOBAL_OUTPUTS[0]), "codex stale\n");
    writeFile(globalPath(DEFAULT_GLOBAL_OUTPUTS[1]), "opencode stale\n");

    const result = JSON.parse(
      runCli(["--json", "--root", projectRoot], { cwd: repoRoot, env: cliEnv })
    );
    const expectedGlobalChanges = [
      { scope: "global", target: DEFAULT_GLOBAL_OUTPUTS[0], status: "updated" },
      { scope: "global", target: DEFAULT_GLOBAL_OUTPUTS[1], status: "updated" },
      ...DEFAULT_GLOBAL_OUTPUTS.slice(2).map((target) => ({
        scope: "global",
        target,
        status: "unchanged"
      }))
    ];
    expectOutputChanges(
      result.changes.filter((change) => change.scope === "global"),
      expectedGlobalChanges
    );

    const codexChange = result.changes.find(
      (change) => change.target === DEFAULT_GLOBAL_OUTPUTS[0]
    );
    const opencodeChange = result.changes.find(
      (change) => change.target === DEFAULT_GLOBAL_OUTPUTS[1]
    );
    expect(codexChange.patch).toContain("codex stale");
    expect(codexChange.patch).toContain("a/~/.codex/AGENTS.md");
    expect(codexChange.patch).not.toContain("opencode stale");
    expect(opencodeChange.patch).toContain("opencode stale");
    expect(opencodeChange.patch).toContain("a/~/.config/opencode/AGENTS.md");
    expect(opencodeChange.patch).not.toContain("codex stale");
  }));

it("returns separate repository patches for primary and Claude companion outputs", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );
    writeFile(path.join(projectRoot, "AGENTS.md"), "primary stale\n");
    writeFile(path.join(projectRoot, "CLAUDE.md"), "companion stale\n");

    const result = JSON.parse(
      runCli(["--json", "--root", projectRoot], { cwd: repoRoot, env: cliEnv })
    );
    expectOutputChanges(
      result.changes.filter((change) => change.scope === "repository"),
      DEFAULT_REPOSITORY_OUTPUTS.map((target) => ({
        scope: "repository",
        target,
        status: "updated"
      }))
    );
    const primaryChange = result.changes.find((change) => change.target === "AGENTS.md");
    const companionChange = result.changes.find((change) => change.target === "CLAUDE.md");
    expect(primaryChange.patch).toContain("primary stale");
    expect(primaryChange.patch).toContain("a/AGENTS.md");
    expect(primaryChange.patch).not.toContain("companion stale");
    expect(companionChange.patch).toContain("companion stale");
    expect(companionChange.patch).toContain("a/CLAUDE.md");
    expect(companionChange.patch).not.toContain("primary stale");
  }));

it("supports --dry-run for compose", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    const stdout = runCli(["--dry-run", "--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    expect(stdout).toMatch(/Composed instruction files:/u);
    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(false);
  }));

it("prints repository and global diffs when outputs change", () =>
  withTempRoot((tempRoot) => {
    const fakeHome = path.join(tempRoot, "home");
    const cliEnv = createCliEnv(fakeHome);
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );
    writeFile(path.join(projectRoot, "AGENTS.md"), "old\n");
    writeFile(path.join(fakeHome, ".codex", "AGENTS.md"), "old-global\n");

    const stdout = runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    expect(stdout).toMatch(/Repository outputs updated/u);
    expect(stdout).toMatch(/Global outputs updated/u);
    expect(stdout).toMatch(/--- BEGIN REPOSITORY DIFF ---/u);
    expect(stdout).toMatch(/--- a\/AGENTS\.md/u);
    expect(stdout).toMatch(/\+\+\+ b\/AGENTS\.md/u);
    expect(stdout).toMatch(/--- BEGIN GLOBAL DIFF ---/u);
    expect(stdout).toMatch(/--- a\/~\/\.codex\/AGENTS\.md/u);
    expect(stdout).toMatch(/\+\+\+ b\/~\/\.codex\/AGENTS\.md/u);
  }));

it("prints unchanged for repository and global outputs when nothing changed", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const stdout = runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });

    expect(stdout).toMatch(/Repository outputs unchanged/u);
    expect(stdout).toMatch(/Global outputs unchanged/u);
    expect(stdout).not.toMatch(/BEGIN DIFF/u);
  }));

// (13) check exits 0 when outputs are current.
it("check exits 0 when repository outputs are current", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const { status, stdout } = runCliStatus(["check", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    expect(status).toBe(0);
    expect(stdout).toMatch(/Repository outputs are up to date/u);
  }));

it("check treats LF and CRLF repository outputs as fresh without changing their bytes", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const outputPaths = DEFAULT_REPOSITORY_OUTPUTS.map((target) => path.join(projectRoot, target));
    const generatedContents = outputPaths.map((outputPath) => fs.readFileSync(outputPath, "utf8"));
    for (const generatedContent of generatedContents) {
      expect(generatedContent.length).toBeGreaterThan(0);
      expect(generatedContent).toMatch(/[\r\n]/u);
    }

    for (const lineEnding of ["\n", "\r\n"]) {
      for (const [index, outputPath] of outputPaths.entries()) {
        const convertedContent = generatedContents[index].replace(/\r\n|\n|\r/gu, lineEnding);
        expect(convertedContent).toContain(lineEnding);
        expect(convertedContent.replaceAll(lineEnding, "")).not.toMatch(/[\r\n]/u);
        fs.writeFileSync(outputPath, convertedContent, "utf8");
      }
      const bytesBefore = outputPaths.map((outputPath) => fs.readFileSync(outputPath));

      const { status, stdout, stderr } = runCliStatus(["check", "--root", projectRoot], {
        cwd: repoRoot,
        env: cliEnv
      });

      expect(status).toBe(0);
      expect(stderr).toBe("");
      expect(stdout).toMatch(/Repository outputs are up to date/u);
      for (const [index, outputPath] of outputPaths.entries()) {
        expect(fs.readFileSync(outputPath)).toEqual(bytesBefore[index]);
      }
    }
  }));

it("check still detects real content differences in CRLF repository outputs", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const agentsPath = path.join(projectRoot, "AGENTS.md");
    const lfContent = fs.readFileSync(agentsPath, "utf8");
    const changedContent = `${lfContent[0] === "!" ? "?" : "!"}${lfContent.slice(1)}`;
    expect(changedContent).not.toBe(lfContent);
    fs.writeFileSync(agentsPath, changedContent.replace(/\r\n|\n|\r/gu, "\r\n"), "utf8");
    const staleBytes = fs.readFileSync(agentsPath);

    const { status, stdout, stderr } = runCliStatus(["check", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });

    expect(status).toBe(1);
    expect(stderr).toBe("");
    expect(stdout).toMatch(/Stale repository outputs/u);
    expect(stdout).toMatch(/- AGENTS\.md/u);
    expect(fs.readFileSync(agentsPath)).toEqual(staleBytes);
  }));

it("check does not inspect global output files", () =>
  withTempRoot((tempRoot) => {
    const fakeHome = path.join(tempRoot, "home");
    const cliEnv = createCliEnv(fakeHome);
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const codexGlobalOutput = path.join(fakeHome, ".codex", "AGENTS.md");
    fs.rmSync(codexGlobalOutput, { force: true });
    fs.mkdirSync(codexGlobalOutput, { recursive: true });

    const { status, stdout, stderr } = runCliStatus(["check", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    expect(status).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toMatch(/Repository outputs are up to date/u);
  }));

// (14) check exits 1 when AGENTS.md is stale.
it("check detects stale AGENTS.md without modifying generated outputs", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    writeFile(path.join(projectRoot, "AGENTS.md"), "stale content\n");
    const staleAgents = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    const claudeBefore = fs.readFileSync(path.join(projectRoot, "CLAUDE.md"), "utf8");

    const { status, stdout } = runCliStatus(["check", "--refresh", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    expect(status).toBe(1);
    expect(stdout).toMatch(/Stale repository outputs/u);
    expect(stdout).toMatch(/- AGENTS\.md/u);
    expect(fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8")).toBe(staleAgents);
    expect(fs.readFileSync(path.join(projectRoot, "CLAUDE.md"), "utf8")).toBe(claudeBefore);
  }));

it("compose repairs stale repository outputs and generated check passes", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const expectedAgents = fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8");
    const expectedClaude = fs.readFileSync(path.join(projectRoot, "CLAUDE.md"), "utf8");
    writeFile(path.join(projectRoot, "AGENTS.md"), "stale AGENTS\n");
    writeFile(path.join(projectRoot, "CLAUDE.md"), "stale CLAUDE\n");

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });

    expect(fs.readFileSync(path.join(projectRoot, "AGENTS.md"), "utf8")).toBe(expectedAgents);
    expect(fs.readFileSync(path.join(projectRoot, "CLAUDE.md"), "utf8")).toBe(expectedClaude);
    const { status } = runCliStatus(["check", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    expect(status).toBe(0);
  }));

// (15) check writes no files.
it("check writes no files", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    const { status } = runCliStatus(["check", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    expect(status).toBe(1);
    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, "CLAUDE.md"))).toBe(false);
  }));

it("check supports --json output", () =>
  withTempRoot((tempRoot) => {
    const fakeHome = path.join(tempRoot, "home");
    const cliEnv = createCliEnv(fakeHome);
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    runCli(["--root", projectRoot], { cwd: repoRoot, env: cliEnv });
    const staleGlobalPath = path.join(fakeHome, ".codex", "AGENTS.md");
    writeFile(staleGlobalPath, "global stale content\n");
    const { status, stdout } = runCliStatus(["check", "--json", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    expect(status).toBe(0);
    const result = JSON.parse(stdout);
    expect(result).toEqual({
      check: true,
      upToDate: true,
      repositoryOutputs: DEFAULT_REPOSITORY_OUTPUTS,
      stale: [],
      changes: expect.any(Array)
    });
    expectOutputChanges(result.changes, [
      ...DEFAULT_REPOSITORY_OUTPUTS.map((target) => ({
        scope: "repository",
        target,
        status: "unchanged"
      }))
    ]);
    expect(fs.readFileSync(staleGlobalPath, "utf8")).toBe("global stale content\n");
  }));

it("init --dry-run does not write files", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const stdout = runCli(["init", "--dry-run", "--root", projectRoot], { cwd: repoRoot });
    expect(stdout).toMatch(/Dry run/u);
    expect(fs.existsSync(path.join(projectRoot, "agent-ruleset.json"))).toBe(false);
  }));

it("init refuses to overwrite an existing ruleset without --force", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: ["local"], profile: "p" }, null, 2)
    );

    expect(() => runCli(["init", "--yes", "--root", projectRoot], { cwd: repoRoot })).toThrow(
      /Ruleset already exists/u
    );
  }));

it("init respects --quiet and --json", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");

    const stdoutQuiet = runCli(["init", "--yes", "--quiet", "--root", projectRoot], {
      cwd: repoRoot
    });
    expect(stdoutQuiet).toBe("");
    expect(fs.existsSync(path.join(projectRoot, "agent-ruleset.json"))).toBe(true);

    fs.rmSync(projectRoot, { recursive: true, force: true });

    const stdoutJson = runCli(["init", "--yes", "--json", "--root", projectRoot], {
      cwd: repoRoot
    });
    const result = JSON.parse(stdoutJson);
    expect(result.dryRun).toBe(false);
    expect(result.initialized).toEqual(["agent-ruleset.json"]);
    expect(result.composed).toEqual([]);
    expect(result.localRules).toBeUndefined();
    expect(stdoutJson).not.toMatch(/Initialized ruleset:/u);
  }));

it("compose respects --dry-run with --json", () =>
  withTempRoot((tempRoot) => {
    const cliEnv = createCliEnv(path.join(tempRoot, "home"));
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");

    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    const stdout = runCli(["--dry-run", "--json", "--root", projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    const result = JSON.parse(stdout);
    expect(result.dryRun).toBe(true);
    expect(result.composed).toEqual(DEFAULT_COMPOSED_OUTPUTS);
    expect(result.repositoryOutputs).toEqual(DEFAULT_REPOSITORY_OUTPUTS);
    expect(result.globalOutputs).toEqual(DEFAULT_GLOBAL_OUTPUTS);
    expectOutputChanges(result.changes, [
      ...DEFAULT_REPOSITORY_OUTPUTS.map((target) => ({
        scope: "repository",
        target,
        status: "updated"
      })),
      ...DEFAULT_GLOBAL_OUTPUTS.map((target) => ({ scope: "global", target, status: "updated" }))
    ]);
    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, "CLAUDE.md"))).toBe(false);
    for (const target of DEFAULT_GLOBAL_OUTPUTS) {
      expect(fs.existsSync(path.join(cliEnv.HOME, target.slice(2).replace(/\//gu, path.sep)))).toBe(
        false
      );
    }
  }));

it("init --dry-run with --json outputs plan", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const stdout = runCli(["init", "--dry-run", "--json", "--root", projectRoot], {
      cwd: repoRoot
    });
    const result = JSON.parse(stdout);
    expect(result.dryRun).toBe(true);
    expect(result.plan).toEqual([{ action: "create", path: "agent-ruleset.json" }]);
    expect(fs.existsSync(path.join(projectRoot, "agent-ruleset.json"))).toBe(false);
  }));

// (17) CLI help and README no longer recommend domains or extra.
it("help and README no longer expose legacy source/domains/extra options", () => {
  const help = runCli(["--help"], { cwd: repoRoot });
  expect(help).not.toMatch(/--domains/u);
  expect(help).not.toMatch(/--extra/u);
  expect(help).not.toMatch(/--source\b/u);
  expect(help).toMatch(/--profile/u);
  expect(help).toMatch(/\bcheck\b/u);

  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
  expect(readme).not.toMatch(/--domains/u);
  expect(readme).not.toMatch(/--extra/u);
  expect(readme).not.toMatch(/"extra"/u);
  expect(readme).not.toMatch(/^\s*"source":/mu);
  expect(readme).toMatch(/"sources"/u);
  expect(readme).toMatch(/"profile"/u);
});

it("budget: no warning when within limits", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");

    writeProfileManifest(sourceRoot, { [BASE_PROFILE]: { domains: [] } });
    writeFile(path.join(rulesRoot, "global", "small.md"), "# Small\nA\nB\nC");
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );

    const { stderr } = runCliResult(["--root", projectRoot], { cwd: repoRoot });
    expect(stderr).toBe("");
  }));

it("budget: emits per-module review advisory to stderr when a module exceeds advisory threshold", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");
    const bigContent = Array.from({ length: 200 }, () => "budget").join(" ");
    const moduleSection = formatRuleBlock(
      path.join(rulesRoot, "global", "big-module.md"),
      bigContent,
      projectRoot
    );
    const moduleTokens = countBudgetTokens(moduleSection);
    const moduleBudget = moduleTokens - 1;

    writeProfileManifest(sourceRoot, { [BASE_PROFILE]: { domains: [] } });
    writeFile(path.join(rulesRoot, "global", "big-module.md"), bigContent);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, sourceRoot)],
          profile: BASE_PROFILE,
          budget: { totalTokens: moduleTokens + 500, moduleTokens: moduleBudget }
        },
        null,
        2
      )
    );

    const { stderr } = runCliResult(["--root", projectRoot], { cwd: repoRoot });
    expect(stderr).not.toMatch(/⚠ Global rules budget exceeded/u);
    expect(stderr).toMatch(
      new RegExp(
        `ℹ Modules over per-module review threshold \\(> ${moduleBudget} tokens, advisory\\):`,
        "u"
      )
    );
    expect(stderr).toMatch(new RegExp(`big-module\\.md: ${moduleTokens} tokens`, "u"));
    expect(stderr).toMatch(/Review whether listed modules contain procedural content/u);
  }));

it("budget: warns to stderr when total tokens exceed total limit", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");
    const globalBlocks = [
      formatRuleBlock(path.join(rulesRoot, "global", "a.md"), "# A\nline1\nline2", projectRoot),
      formatRuleBlock(path.join(rulesRoot, "global", "b.md"), "# B\nline1\nline2", projectRoot),
      formatRuleBlock(path.join(rulesRoot, "global", "c.md"), "# C\nline1\nline2", projectRoot)
    ];
    const totalTokens = countBudgetTokens(buildGlobalOutput(globalBlocks));
    const totalBudget = totalTokens - 1;

    writeProfileManifest(sourceRoot, { [BASE_PROFILE]: { domains: [] } });
    writeFile(path.join(rulesRoot, "global", "a.md"), "# A\nline1\nline2");
    writeFile(path.join(rulesRoot, "global", "b.md"), "# B\nline1\nline2");
    writeFile(path.join(rulesRoot, "global", "c.md"), "# C\nline1\nline2");
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, sourceRoot)],
          profile: BASE_PROFILE,
          budget: { totalTokens: totalBudget, moduleTokens: DEFAULT_MODULE_BUDGET * 4 }
        },
        null,
        2
      )
    );

    const { stderr } = runCliResult(["--root", projectRoot], { cwd: repoRoot });
    expect(stderr).toMatch(
      new RegExp(
        `⚠ Global rules budget exceeded \\(${BUDGET_TOKENIZER}\\): ${totalTokens}/${totalBudget} tokens`,
        "u"
      )
    );
  }));

it("budget: warning is suppressed with --quiet", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");
    const bigContent = Array.from({ length: 200 }, () => "budget").join(" ");
    const moduleSection = formatRuleBlock(
      path.join(rulesRoot, "global", "big-module.md"),
      bigContent,
      projectRoot
    );
    const moduleTokens = countBudgetTokens(moduleSection);

    writeProfileManifest(sourceRoot, { [BASE_PROFILE]: { domains: [] } });
    writeFile(path.join(rulesRoot, "global", "big-module.md"), bigContent);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, sourceRoot)],
          profile: BASE_PROFILE,
          budget: { totalTokens: moduleTokens + 500, moduleTokens: moduleTokens - 1 }
        },
        null,
        2
      )
    );

    const { stderr } = runCliResult(["--quiet", "--root", projectRoot], { cwd: repoRoot });
    expect(stderr).toBe("");
  }));

it("budget: json output includes budget data when module advisory triggers", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");
    const overRule = formatRuleBlock(
      path.join(rulesRoot, "global", "over.md"),
      "# Over\nA\nB\nC",
      projectRoot
    );
    const moduleTokens = countBudgetTokens(overRule);

    writeProfileManifest(sourceRoot, { [BASE_PROFILE]: { domains: [] } });
    writeFile(path.join(rulesRoot, "global", "over.md"), "# Over\nA\nB\nC");
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, sourceRoot)],
          profile: BASE_PROFILE,
          budget: { totalTokens: moduleTokens + 500, moduleTokens: moduleTokens - 1 }
        },
        null,
        2
      )
    );

    const stdout = runCli(["--json", "--root", projectRoot], { cwd: repoRoot });
    const result = JSON.parse(stdout);
    expect(result.budget.totalExceeded).toBe(false);
    expect(result.budget.moduleReviewTriggered).toBe(true);
    expect(result.budget.tokenizer).toBe(BUDGET_TOKENIZER);
    expect(result.budget.overBudgetModules).toHaveLength(1);
    expect(result.budget.overBudgetModules[0].name).toBe("over.md");
    expect(result.budget.overBudgetModules[0].tokens).toBe(moduleTokens);
  }));

it("budget: apply-rules emits per-module review advisory on module advisory trigger", () =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    const rulesRoot = path.join(sourceRoot, "rules");
    const ruleSection = formatRuleBlock(
      path.join(rulesRoot, "global", "rule.md"),
      "# Rule\nA\nB",
      projectRoot
    );
    const moduleTokens = countBudgetTokens(ruleSection);

    writeProfileManifest(sourceRoot, { [BASE_PROFILE]: { domains: [] } });
    writeFile(path.join(rulesRoot, "global", "rule.md"), "# Rule\nA\nB");
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, sourceRoot)],
          profile: BASE_PROFILE,
          budget: { totalTokens: moduleTokens + 500, moduleTokens: moduleTokens - 1 }
        },
        null,
        2
      )
    );

    const { stderr } = runCliResult(["apply-rules", "--root", projectRoot], { cwd: repoRoot });
    expect(stderr).not.toMatch(/⚠ Global rules budget exceeded/u);
    expect(stderr).toMatch(/ℹ Modules over per-module review threshold/u);
    expect(stderr).toMatch(new RegExp(`rule\\.md: ${moduleTokens} tokens`, "u"));
  }));

it.each([7999, 8000, 8001])(
  "check-budget measures real %i-token output at the hard boundary",
  (tokens) =>
    withTempRoot((tempRoot) => {
      const projectRoot = path.join(tempRoot, "project");
      const sourceRoot = path.join(tempRoot, "rules-source");
      fs.mkdirSync(projectRoot, { recursive: true });
      writeGlobalRuleAtTokenCount(projectRoot, sourceRoot, tokens);
      writeFile(
        path.join(projectRoot, "agent-ruleset.json"),
        JSON.stringify(
          {
            sources: [relSource(projectRoot, sourceRoot)],
            profile: BASE_PROFILE,
            global: false,
            budget: { totalTokens: 8000 }
          },
          null,
          2
        )
      );

      const result = runCliStatus(["check-budget", "--json", "--root", projectRoot], {
        cwd: repoRoot
      });
      const report = JSON.parse(result.stdout).budget;
      expect(report.totalTokens).toBe(tokens);
      expect(report.canonicalTokens).toBe(tokens);
      expect(report.actualTokens).toBeLessThanOrEqual(report.canonicalTokens);
      expect(report.remainingTokens).toBe(8000 - tokens);
      expect(report.totalExceeded).toBe(tokens > 8000);
      expect(report.softTargetTokens).toBe(7000);
      expect(report.reserveTokens).toBe(1000);
      expect(report.softTargetExceeded).toBe(tokens > 7000);
      expect(result.status).toBe(tokens > 8000 ? 1 : 0);
    })
);

it.each([7000, 7001])("check-budget reports the %i-token soft boundary as advisory", (tokens) =>
  withTempRoot((tempRoot) => {
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    fs.mkdirSync(projectRoot, { recursive: true });
    writeGlobalRuleAtTokenCount(projectRoot, sourceRoot, tokens);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE },
        null,
        2
      )
    );
    const result = runCliStatus(["check-budget", "--json", "--root", projectRoot], {
      cwd: repoRoot
    });
    const report = JSON.parse(result.stdout).budget;
    expect(report.totalTokens).toBe(tokens);
    expect(report.canonicalTokens).toBe(tokens);
    expect(report.actualTokens).toBeLessThanOrEqual(report.canonicalTokens);
    expect(report.softTargetExceeded).toBe(tokens > 7000);
    expect(report.totalExceeded).toBe(false);
    expect(result.status).toBe(0);
  })
);

it("check-budget selects the larger whole-composition provenance count", () =>
  withTempRoot((tempRoot) => {
    const sourceRoot = path.join(tempRoot, "source");
    const projectRoot = path.join(tempRoot, ...Array(36).fill("deep"), "project");
    const rulesRoot = path.join(sourceRoot, "rules");
    writeBaseSource(sourceRoot);
    writeFile(path.join(rulesRoot, "global", "rule.md"), `# Provenance\n${" words".repeat(80)}`);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        { sources: [relSource(projectRoot, sourceRoot)], profile: BASE_PROFILE, global: false },
        null,
        2
      )
    );
    const result = runCliStatus(["check-budget", "--json", "--root", projectRoot], {
      cwd: repoRoot
    });
    expect(result.status, result.stderr).toBe(0);
    const budget = JSON.parse(result.stdout).budget;
    expect(budget.actualTokens).toBeGreaterThan(budget.canonicalTokens);
    expect(budget.totalTokens).toBe(budget.actualTokens);
    expect(budget.totalTokens).toBeLessThan(budget.actualTokens + budget.canonicalTokens);
  }));

it("check-budget reads GitHub workspace edits rather than cache and identifies the workspace", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    const rulePath = path.join(fixture.workspaceRoot, "rules", "global", "only.md");
    writeFile(rulePath, `# Edited\n${" workspace".repeat(1200)}`);
    const result = runCliStatus(["check-budget", "--json", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.workspaces).toEqual([
      { source: "github:test-owner/test-repo", path: fixture.workspaceRoot }
    ]);
    const expectedBlock =
      `Source: github:test-owner/test-repo@HEAD/rules/global/only.md\n\n` +
      fs.readFileSync(rulePath, "utf8");
    const actualTokens = countBudgetTokens(buildGlobalOutput([expectedBlock]));
    const canonicalBlock =
      `Source: ${normalizePath(path.relative(path.join(os.tmpdir(), "agent-rules-budget-canonical"), rulePath))}\n\n` +
      fs.readFileSync(rulePath, "utf8");
    const canonicalTokens = countBudgetTokens(buildGlobalOutput([canonicalBlock]));
    expect(parsed.budget.actualTokens).toBe(actualTokens);
    expect(parsed.budget.canonicalTokens).toBe(canonicalTokens);
    expect(parsed.budget.totalTokens).toBe(Math.max(actualTokens, canonicalTokens));
    if (canonicalTokens > actualTokens) {
      expect(parsed.budget.totalTokens).toBe(canonicalTokens);
    }
    expect(parsed.budget.totalTokens).toBeGreaterThan(1000);
  }));

itGitWorkspace(
  "apply-rules blocks canonical 8001-token output even when actual provenance is lower",
  () =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      fs.rmSync(path.join(fixture.workspaceRoot, "rules", "global", "only.md"));
      writeGlobalRuleAtTokenCount(fixture.projectRoot, fixture.workspaceRoot, 8001);
      const check = runCliStatus(["check-budget", "--json", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      expect(check.status).toBe(1);
      const report = JSON.parse(check.stdout).budget;
      expect(report.canonicalTokens).toBe(8001);
      expect(report.actualTokens).toBeLessThan(8001);
      expect(report.totalTokens).toBe(8001);
      const remoteBefore = getRemoteBranchSha(fixture);
      const rulesetPath = path.join(fixture.projectRoot, "agent-ruleset.json");
      const ruleset = JSON.parse(fs.readFileSync(rulesetPath, "utf8"));
      ruleset.global = false;
      writeFile(rulesetPath, JSON.stringify(ruleset, null, 2));
      const rulesetBytes = fs.readFileSync(rulesetPath);
      const apply = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      expect(apply.status).not.toBe(0);
      expect(apply.stderr).toMatch(/Global rules hard budget exceeded/u);
      expect(apply.stderr.match(/Deprecated ruleset key "global"/gu)).toHaveLength(1);
      expect(getRemoteBranchSha(fixture)).toBe(remoteBefore);
      expect(fs.existsSync(path.join(fixture.projectRoot, "AGENTS.md"))).toBe(false);
      expect(fs.readFileSync(rulesetPath)).toEqual(rulesetBytes);
      for (const target of DEFAULT_GLOBAL_OUTPUTS) {
        const globalPath = path.join(fixture.home, target.slice(2).replace(/\//gu, path.sep));
        expect(fs.existsSync(globalPath)).toBe(false);
      }
    })
);

itGitWorkspace("apply-rules pushes a clean canonical workspace at exactly 8000 tokens", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    fs.rmSync(path.join(fixture.workspaceRoot, "rules", "global", "only.md"));
    writeGlobalRuleAtTokenCount(fixture.projectRoot, fixture.workspaceRoot, 8000);
    runGit(["add", "."], { cwd: fixture.workspaceRoot, env: fixture.env });
    runGit(["commit", "-m", "Set global rules at hard limit"], {
      cwd: fixture.workspaceRoot,
      env: {
        ...fixture.env,
        GIT_AUTHOR_NAME: "Test User",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test User",
        GIT_COMMITTER_EMAIL: "test@example.com"
      }
    });
    const apply = runCliStatus(["apply-rules", "--json", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(apply.status).toBe(0);
    expect(JSON.parse(apply.stdout).editableBudget.totalTokens).toBe(8000);
    expect(JSON.parse(apply.stdout).editableBudget.remainingTokens).toBe(0);
    expect(getRemoteBranchSha(fixture)).toBe(
      runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })
    );
  })
);

itGitWorkspace("apply-rules dry-run leaves Git refs, status, and generated files unchanged", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    pushRemoteCommitWithoutAdvancingLocalCanonical(fixture, "Remote advanced before dry-run");
    const trackingBefore = runGit(["rev-parse", `refs/remotes/origin/${fixture.defaultBranch}`], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    const remoteBefore = getRemoteBranchSha(fixture);
    const headBefore = runGit(["rev-parse", "HEAD"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    const statusBefore = runGit(["status", "--porcelain"], {
      cwd: fixture.workspaceRoot,
      env: fixture.env
    });
    const tracePath = path.join(tempRoot, "dry-run-git-trace.log");
    fixture.env.GIT_TRACE = tracePath;
    const repositoryOutputPaths = [
      path.join(fixture.projectRoot, "AGENTS.md"),
      path.join(fixture.projectRoot, "CLAUDE.md")
    ];
    const repositoryOutputContents = [
      "existing repository instructions\n",
      "existing Claude output\n"
    ];
    repositoryOutputPaths.forEach((filePath, index) =>
      writeFile(filePath, repositoryOutputContents[index])
    );
    const globalOutputPath = path.join(fixture.home, ".codex", "AGENTS.md");
    const globalOutputContent = "existing global instructions\n";
    writeFile(globalOutputPath, globalOutputContent);
    const rulesetPath = path.join(fixture.projectRoot, "agent-ruleset.json");
    const ruleset = JSON.parse(fs.readFileSync(rulesetPath, "utf8"));
    ruleset.global = false;
    writeFile(rulesetPath, JSON.stringify(ruleset, null, 2));
    const rulesetBytes = fs.readFileSync(rulesetPath);
    const result = runCliStatus(
      ["apply-rules", "--dry-run", "--json", "--root", fixture.projectRoot],
      {
        cwd: repoRoot,
        env: fixture.env
      }
    );
    expect(result.status).toBe(0);
    const resultJson = JSON.parse(result.stdout);
    expect(resultJson.dryRun).toBe(true);
    expect(resultJson.globalOutputs).toEqual(DEFAULT_GLOBAL_OUTPUTS);
    expect(
      resultJson.changes.filter(({ scope, status }) => scope === "global" && status === "updated")
    ).toHaveLength(5);
    expect(result.stderr.match(/Deprecated ruleset key "global"/gu)).toHaveLength(1);
    expect(fs.readFileSync(rulesetPath)).toEqual(rulesetBytes);
    expect(getRemoteBranchSha(fixture)).toBe(remoteBefore);
    expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
      headBefore
    );
    expect(
      runGit(["status", "--porcelain"], { cwd: fixture.workspaceRoot, env: fixture.env })
    ).toBe(statusBefore);
    expect(
      runGit(["rev-parse", `refs/remotes/origin/${fixture.defaultBranch}`], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      })
    ).toBe(trackingBefore);
    expect(repositoryOutputPaths.map((filePath) => fs.readFileSync(filePath, "utf8"))).toEqual(
      repositoryOutputContents
    );
    expect(fs.readFileSync(globalOutputPath, "utf8")).toBe(globalOutputContent);
    for (const target of DEFAULT_GLOBAL_OUTPUTS.slice(1)) {
      const otherGlobalPath = path.join(fixture.home, target.slice(2).replace(/\//gu, path.sep));
      expect(fs.existsSync(otherGlobalPath)).toBe(false);
    }
    expect(fs.readFileSync(tracePath, "utf8")).not.toMatch(
      /built-in: git (fetch|checkout|merge|push)/u
    );
  })
);

it.each([
  [
    "a changed Doorstop input while the generated rule remains unchanged",
    (sourceRoot) =>
      writeFile(
        path.join(sourceRoot, "requirements", "QAU001.yml"),
        "level: 1\ntext: Changed requirement\n"
      ),
    "requirements/QAU001.yml"
  ],
  [
    "a stale generated rule view",
    (sourceRoot) =>
      writeFile(
        path.join(sourceRoot, "rules", "domains", "education", "question-authoring.md"),
        "# Stale question authoring\n"
      ),
    "rules/domains/education/question-authoring.md"
  ],
  [
    "a stale generated rationale view",
    (sourceRoot) =>
      writeFile(
        path.join(sourceRoot, "rationale", "domains", "education", "question-authoring.md"),
        "# Stale rationale\n"
      ),
    "rationale/domains/education/question-authoring.md"
  ],
  [
    "a missing manifest for a Doorstop producer",
    (sourceRoot) => fs.rmSync(path.join(sourceRoot, "generated-rules.sha256")),
    "manifest is required"
  ],
  [
    "a malformed manifest",
    (sourceRoot) => writeFile(path.join(sourceRoot, "generated-rules.sha256"), "not a checksum\n"),
    "malformed checksum line"
  ],
  [
    "an uppercase checksum hash",
    (sourceRoot) => {
      const manifestPath = path.join(sourceRoot, "generated-rules.sha256");
      const content = fs.readFileSync(manifestPath, "utf8");
      const firstLineEnd = content.indexOf("\n");
      const firstLine = content
        .slice(0, firstLineEnd)
        .replace(/[a-f]/u, (letter) => letter.toUpperCase());
      writeFile(manifestPath, `${firstLine}${content.slice(firstLineEnd)}`);
    },
    "malformed checksum line"
  ],
  [
    "an unsorted manifest",
    (sourceRoot) => {
      const manifestPath = path.join(sourceRoot, "generated-rules.sha256");
      const lines = fs.readFileSync(manifestPath, "utf8").trimEnd().split("\n");
      [lines[0], lines[1]] = [lines[1], lines[0]];
      writeFile(manifestPath, `${lines.join("\n")}\n`);
    },
    "strict UTF-8 lexical order"
  ],
  [
    "a manifest without one terminal LF",
    (sourceRoot) => {
      const manifestPath = path.join(sourceRoot, "generated-rules.sha256");
      const content = fs.readFileSync(manifestPath, "utf8");
      writeFile(manifestPath, content.slice(0, -1));
    },
    "exactly one terminal LF"
  ],
  [
    "a manifest with multiple terminal LFs",
    (sourceRoot) => {
      const manifestPath = path.join(sourceRoot, "generated-rules.sha256");
      const content = fs.readFileSync(manifestPath, "utf8");
      writeFile(manifestPath, `${content}\n`);
    },
    "exactly one terminal LF"
  ],
  [
    "a deleted requirement",
    (sourceRoot) => fs.rmSync(path.join(sourceRoot, "requirements", "QAU001.yml")),
    "requirements/"
  ],
  [
    "an extra requirement missing from the manifest",
    (sourceRoot) => writeFile(path.join(sourceRoot, "requirements", "QAU002.yml"), "text: Extra\n"),
    "requirements/"
  ],
  [
    "a checksum mismatch",
    (sourceRoot) => {
      const manifestPath = path.join(sourceRoot, "generated-rules.sha256");
      const lines = fs.readFileSync(manifestPath, "utf8").trimEnd().split("\n");
      const first = lines[0] ?? "";
      lines[0] = `${first[0] === "0" ? "1" : "0"}${first.slice(1)}`;
      writeFile(manifestPath, `${lines.join("\n")}\n`);
    },
    "SHA-256 does not match"
  ],
  [
    "a duplicate manifest path",
    (sourceRoot) => {
      const manifestPath = path.join(sourceRoot, "generated-rules.sha256");
      const content = fs.readFileSync(manifestPath, "utf8");
      writeFile(
        manifestPath,
        `${content.slice(0, -1)}\n${content.slice(0, content.indexOf("\n"))}\n`
      );
    },
    "duplicate path"
  ],
  [
    "a case-insensitive manifest path collision",
    (sourceRoot) => {
      const manifestPath = path.join(sourceRoot, "generated-rules.sha256");
      const content = fs.readFileSync(manifestPath, "utf8");
      writeFile(
        manifestPath,
        `${content.slice(0, -1)}\n${"0".repeat(64)}  RULES/DOMAINS/EDUCATION/QUESTION-AUTHORING.md\n`
      );
    },
    "case-insensitive path collision"
  ],
  [
    "an unsafe parent traversal path",
    (sourceRoot) => {
      const manifestPath = path.join(sourceRoot, "generated-rules.sha256");
      const content = fs.readFileSync(manifestPath, "utf8");
      writeFile(manifestPath, `${content.slice(0, -1)}\n${"0".repeat(64)}  ../outside.md\n`);
    },
    "noncanonical component"
  ],
  [
    "a Windows alternate data stream path",
    (sourceRoot) => {
      const manifestPath = path.join(sourceRoot, "generated-rules.sha256");
      const content = fs.readFileSync(manifestPath, "utf8");
      writeFile(
        manifestPath,
        `${content.slice(0, -1)}\n${"0".repeat(64)}  rules/generated.md:stream\n`
      );
    },
    "canonical UTF-8 repository-relative text"
  ]
])("apply-rules rejects %s before writing outputs", (_label, mutate, expected) =>
  withTempRoot((tempRoot) => {
    const fixture = createLocalDoorstopProject(tempRoot);
    mutate(fixture.sourceRoot);
    const outputsBefore = captureApplyOutputs(fixture);
    const result = runCliStatus(["apply-rules", "--json", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(expected);
    expect(result.stderr).toContain(path.join(fixture.sourceRoot, "README.md"));
    expect(result.stderr).toContain("commit the changes before running apply-rules");
    expect(captureApplyOutputs(fixture)).toEqual(outputsBefore);
  })
);

it("apply-rules rejects a symlink or junction in the requirements tree", () =>
  withTempRoot((tempRoot) => {
    const fixture = createLocalDoorstopProject(tempRoot);
    const externalRequirements = path.join(tempRoot, "external-requirements");
    const linkPath = path.join(fixture.sourceRoot, "requirements", "linked");
    fs.mkdirSync(externalRequirements, { recursive: true });
    writeFile(path.join(externalRequirements, "outside.yml"), "text: Outside\n");
    fs.symlinkSync(externalRequirements, linkPath, "junction");

    const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("symlink or junction");
    expect(result.stderr).toContain("requirements/linked");
    expect(fs.existsSync(path.join(fixture.projectRoot, "AGENTS.md"))).toBe(false);
  }));

it("apply-rules rejects a declared rationale without a matching rule path", () =>
  withTempRoot((tempRoot) => {
    const fixture = createLocalDoorstopProject(tempRoot);
    const orphanRationale = "rationale/domains/education/orphan.md";
    writeFile(path.join(fixture.sourceRoot, ...orphanRationale.split("/")), "# Orphan rationale\n");
    writeGeneratedRulesManifest(fixture.sourceRoot, [...DOORSTOP_FIXTURE_PATHS, orphanRationale]);
    const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      "rationale view has no matching rules/domains/education/orphan.md"
    );
  }));

it("apply-rules rejects symlinked ancestors of a declared generated view", () =>
  withTempRoot((tempRoot) => {
    const fixture = createLocalDoorstopProject(tempRoot);
    const externalDirectory = path.join(tempRoot, "external-generated-view");
    const declaredDirectory = path.join(fixture.sourceRoot, "rules", "domains", "education");
    const externalRule = path.join(externalDirectory, "question-authoring.md");
    fs.mkdirSync(externalDirectory, { recursive: true });
    writeFile(externalRule, "# External rule\n");
    fs.rmSync(declaredDirectory, { recursive: true });
    fs.symlinkSync(externalDirectory, declaredDirectory, "junction");
    const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("covered path or ancestor is a symlink or junction");
    expect(result.stderr).toContain("rules/domains/education/question-authoring.md");
  }));

it("apply-rules accepts a valid CRLF manifest and does not execute source repository scripts", () =>
  withTempRoot((tempRoot) => {
    const executionMarker = path.join(tempRoot, "source-script-ran.txt");
    const fixture = createLocalDoorstopProject(tempRoot, { eol: "\r\n", executionMarker });
    const result = runCliStatus(["apply-rules", "--json", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toHaveProperty("editableBudget");
    expect(fs.existsSync(executionMarker)).toBe(false);
    expect(fs.existsSync(path.join(fixture.projectRoot, "AGENTS.md"))).toBe(true);
  }));

it("apply-rules rejects malformed UTF-8 in a declared source file", () =>
  withTempRoot((tempRoot) => {
    const fixture = createLocalDoorstopProject(tempRoot);
    const requirementPath = path.join(fixture.sourceRoot, "requirements", "QAU001.yml");
    fs.writeFileSync(requirementPath, Buffer.from([0xff, 0xfe]));
    const manifestPath = path.join(fixture.sourceRoot, "generated-rules.sha256");
    const lines = fs.readFileSync(manifestPath, "utf8").trimEnd().split("\n");
    const index = lines.findIndex((line) => line.endsWith("  requirements/QAU001.yml"));
    lines[index] = `${sha256(Buffer.from([0xff, 0xfe]))}  requirements/QAU001.yml`;
    writeFile(manifestPath, `${lines.join("\n")}\n`);
    const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("file is not valid UTF-8");
  }));

it("apply-rules dry-run accepts a valid manifest with unchanged JSON shape and no writes", () =>
  withTempRoot((tempRoot) => {
    const fixture = createLocalDoorstopProject(tempRoot);
    const outputsBefore = captureApplyOutputs(fixture);
    const result = runCliStatus(
      ["apply-rules", "--dry-run", "--json", "--root", fixture.projectRoot],
      { cwd: repoRoot, env: fixture.env }
    );
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(Object.keys(report)).toEqual([
      "composed",
      "repositoryOutputs",
      "globalOutputs",
      "changes",
      "dryRun",
      "budget"
    ]);
    expect(report.dryRun).toBe(true);
    expect(captureApplyOutputs(fixture)).toEqual(outputsBefore);
  }));

it("apply-rules accepts a generic source manifest without Doorstop markers", () =>
  withTempRoot((tempRoot) => {
    const fixture = createLocalDoorstopProject(tempRoot);
    fs.rmSync(path.join(fixture.sourceRoot, "requirements"), { recursive: true });
    fs.rmSync(path.join(fixture.sourceRoot, "tools"), { recursive: true });
    fs.rmSync(path.join(fixture.sourceRoot, "rationale"), { recursive: true });
    fs.rmSync(path.join(fixture.sourceRoot, "generated-rules.sha256"));
    writeFile(path.join(fixture.sourceRoot, "requirements", "source.yml"), "input: retained\n");
    writeFile(path.join(fixture.sourceRoot, "rules", "generated", "view.md"), "# Generated\n");
    writeGeneratedRulesManifest(fixture.sourceRoot, [
      "requirements/source.yml",
      "rules/generated/view.md"
    ]);
    const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status, result.stderr).toBe(0);
  }));

it("ordinary compose and check remain usable for an unintegrated Doorstop source", () =>
  withTempRoot((tempRoot) => {
    const fixture = createLocalDoorstopProject(tempRoot);
    fs.rmSync(path.join(fixture.sourceRoot, "generated-rules.sha256"));
    const compose = runCliStatus(["--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(compose.status, compose.stderr).toBe(0);
    const check = runCliStatus(["check", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(check.status, check.stderr).toBe(0);
    const outputsAfterCompose = captureApplyOutputs(fixture);
    const apply = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(apply.status).not.toBe(0);
    expect(apply.stderr).toContain("manifest is required for the recognized Doorstop producer");
    expect(captureApplyOutputs(fixture)).toEqual(outputsAfterCompose);
  }));

it("apply-rules preserves ordinary local sources reached through a source-root junction", () =>
  withTempRoot((tempRoot) => {
    const home = path.join(tempRoot, "home");
    const sourceTarget = path.join(tempRoot, "source-target");
    const sourceLink = path.join(tempRoot, "source-link");
    const projectRoot = path.join(tempRoot, "project");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });
    writeBaseSource(sourceTarget);
    fs.symlinkSync(sourceTarget, sourceLink, "junction");
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: ["../source-link"], profile: "base" }, null, 2)
    );

    const result = runCliStatus(["apply-rules", "--root", projectRoot], {
      cwd: repoRoot,
      env: createCliEnv(home)
    });
    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(true);
  }));

it("edit-rules stays usable for stale Doorstop sources and guides edits to canonical inputs", () =>
  withTempRoot((tempRoot) => {
    const fixture = createLocalDoorstopProject(tempRoot);
    writeFile(
      path.join(fixture.sourceRoot, "requirements", "QAU001.yml"),
      "level: 1\ntext: Stale input is still editable\n"
    );
    const result = runCliStatus(["edit-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(path.join(fixture.sourceRoot, "README.md"));
    expect(result.stdout).toContain("canonical Doorstop requirement YAMLs");
    expect(result.stdout).toContain(
      "generate the rule and rationale views plus generated-rules.sha256"
    );
    expect(result.stdout).toContain("do not edit generated Markdown");
    expect(result.stdout).toContain(
      "commit the inputs, generated views, and manifest before apply-rules"
    );
    expect(result.stdout).not.toContain("commit and push");
  }));

itGitWorkspace(
  "apply-rules pushes a valid Doorstop manifest from a local bare GitHub workspace",
  () =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      const executionMarker = path.join(tempRoot, "source-script-ran.txt");
      writeDoorstopSource(fixture.workspaceRoot, { executionMarker });
      runGit(["add", "."], { cwd: fixture.workspaceRoot, env: fixture.env });
      runGit(["commit", "-m", "Add verified Doorstop source views"], {
        cwd: fixture.workspaceRoot,
        env: {
          ...fixture.env,
          GIT_AUTHOR_NAME: "Test User",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test User",
          GIT_COMMITTER_EMAIL: "test@example.com"
        }
      });
      const localHead = runGit(["rev-parse", "HEAD"], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      });
      const result = runCliStatus(["apply-rules", "--json", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      expect(result.status, result.stderr).toBe(0);
      expect(getRemoteBranchSha(fixture)).toBe(localHead);
      expect(fs.existsSync(executionMarker)).toBe(false);
      expect(fs.existsSync(path.join(fixture.projectRoot, "AGENTS.md"))).toBe(true);
    })
);

itGitWorkspace("a later stale source prevents an earlier GitHub workspace push", () =>
  withTempRoot((tempRoot) => {
    const first = createGithubWorkspaceFixture(tempRoot);
    const second = createGithubWorkspaceFixture(tempRoot, { repo: "second-repo" });
    writeFile(
      path.join(first.projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: [first.source, second.source], profile: "base" }, null, 2)
    );
    commitFile(first.workspaceRoot, "rules/global/only.md", "# Ahead\nFirst source\n", first.env);
    writeDoorstopSource(second.workspaceRoot);
    writeFile(
      path.join(second.workspaceRoot, "requirements", "QAU001.yml"),
      "level: 1\ntext: Stale requirement\n"
    );
    runGit(["add", "."], { cwd: second.workspaceRoot, env: second.env });
    runGit(["commit", "-m", "Commit stale later source"], {
      cwd: second.workspaceRoot,
      env: {
        ...second.env,
        GIT_AUTHOR_NAME: "Test User",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test User",
        GIT_COMMITTER_EMAIL: "test@example.com"
      }
    });
    const outputsBefore = captureApplyOutputs(first);
    const firstRemoteBefore = getRemoteBranchSha(first);
    const secondRemoteBefore = getRemoteBranchSha(second);
    const result = runCliStatus(["apply-rules", "--root", first.projectRoot], {
      cwd: repoRoot,
      env: first.env
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("SHA-256 does not match");
    expect(getRemoteBranchSha(first)).toBe(firstRemoteBefore);
    expect(getRemoteBranchSha(second)).toBe(secondRemoteBefore);
    expect(captureApplyOutputs(first)).toEqual(outputsBefore);
  })
);

itGitWorkspace(
  "a fast-forward that introduces a stale manifest blocks push and output writes",
  () =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      writeDoorstopSource(fixture.workspaceRoot);
      runGit(["add", "."], { cwd: fixture.workspaceRoot, env: fixture.env });
      runGit(["commit", "-m", "Add valid generated source views"], {
        cwd: fixture.workspaceRoot,
        env: {
          ...fixture.env,
          GIT_AUTHOR_NAME: "Test User",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test User",
          GIT_COMMITTER_EMAIL: "test@example.com"
        }
      });
      runGit(["push", "origin", fixture.defaultBranch], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      });
      prepareRemoteWriter(fixture);
      writeFile(
        path.join(fixture.seedRoot, "requirements", "QAU001.yml"),
        "level: 1\ntext: Remote stale requirement\n"
      );
      runGit(["add", "requirements/QAU001.yml"], { cwd: fixture.seedRoot, env: fixture.env });
      runGit(["commit", "-m", "Introduce stale remote source"], {
        cwd: fixture.seedRoot,
        env: {
          ...fixture.env,
          GIT_AUTHOR_NAME: "Test User",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test User",
          GIT_COMMITTER_EMAIL: "test@example.com"
        }
      });
      runGit(["push", "origin", fixture.defaultBranch], {
        cwd: fixture.seedRoot,
        env: fixture.env
      });
      const remoteStaleHead = getRemoteBranchSha(fixture);
      const outputsBefore = captureApplyOutputs(fixture);

      const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("SHA-256 does not match");
      expect(getRemoteBranchSha(fixture)).toBe(remoteStaleHead);
      expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
        remoteStaleHead
      );
      expect(captureApplyOutputs(fixture)).toEqual(outputsBefore);
    })
);

itGitWorkspace(
  "apply-rules dry-run rejects a stale manifest without changing refs, status, or outputs",
  () =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      writeDoorstopSource(fixture.workspaceRoot);
      runGit(["add", "."], { cwd: fixture.workspaceRoot, env: fixture.env });
      runGit(["commit", "-m", "Add valid generated source views"], {
        cwd: fixture.workspaceRoot,
        env: {
          ...fixture.env,
          GIT_AUTHOR_NAME: "Test User",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test User",
          GIT_COMMITTER_EMAIL: "test@example.com"
        }
      });
      runGit(["push", "origin", fixture.defaultBranch], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      });
      const requirementPath = path.join(fixture.workspaceRoot, "requirements", "QAU001.yml");
      writeFile(requirementPath, "level: 1\ntext: Stale dry-run requirement\n");
      const outputsBefore = captureApplyOutputs(fixture);
      const remoteBefore = getRemoteBranchSha(fixture);
      const headBefore = runGit(["rev-parse", "HEAD"], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      });
      const trackingBefore = runGit(["rev-parse", `refs/remotes/origin/${fixture.defaultBranch}`], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      });
      const statusBefore = runGit(["status", "--porcelain"], {
        cwd: fixture.workspaceRoot,
        env: fixture.env
      });
      const tracePath = path.join(tempRoot, "stale-dry-run-git-trace.log");
      const result = runCliStatus(
        ["apply-rules", "--dry-run", "--json", "--root", fixture.projectRoot],
        { cwd: repoRoot, env: { ...fixture.env, GIT_TRACE: tracePath } }
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("SHA-256 does not match");
      expect(getRemoteBranchSha(fixture)).toBe(remoteBefore);
      expect(runGit(["rev-parse", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env })).toBe(
        headBefore
      );
      expect(
        runGit(["rev-parse", `refs/remotes/origin/${fixture.defaultBranch}`], {
          cwd: fixture.workspaceRoot,
          env: fixture.env
        })
      ).toBe(trackingBefore);
      expect(
        runGit(["status", "--porcelain"], { cwd: fixture.workspaceRoot, env: fixture.env })
      ).toBe(statusBefore);
      expect(captureApplyOutputs(fixture)).toEqual(outputsBefore);
      expect(fs.readFileSync(tracePath, "utf8")).not.toMatch(
        /built-in: git (fetch|checkout|merge|push)/u
      );
    })
);

it("apply-rules detects a generated source mutation during final budget measurement", () =>
  withTempRoot((tempRoot) => {
    const fixture = createLocalDoorstopProject(tempRoot);
    const hookPath = path.join(tempRoot, "mutate-on-budget-read.cjs");
    const markerPath = path.join(tempRoot, "mutation-happened.txt");
    const hook = `
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const trigger = ${JSON.stringify(path.join(fixture.sourceRoot, "rules", "global", "only.md"))};
const requirement = ${JSON.stringify(path.join(fixture.sourceRoot, "requirements", "QAU002.yml"))};
const generatedRule = ${JSON.stringify(path.join(fixture.sourceRoot, "rules", "domains", "education", "question-authoring.md"))};
const manifest = ${JSON.stringify(path.join(fixture.sourceRoot, "generated-rules.sha256"))};
const marker = ${JSON.stringify(markerPath)};
const originalReadFileSync = fs.readFileSync.bind(fs);
let reads = 0;
let changed = false;
fs.readFileSync = function (file, ...args) {
  const result = originalReadFileSync(file, ...args);
  if (!changed && path.resolve(String(file)) === path.resolve(trigger) && ++reads === 4) {
    changed = true;
    const updatedRequirement = Buffer.from("level: 1\\ntext: Added during measurement\\n", "utf8");
    const updatedRule = Buffer.from("# Question authoring\\nChanged during measurement.\\n", "utf8");
    fs.writeFileSync(requirement, updatedRequirement);
    fs.writeFileSync(generatedRule, updatedRule);
    const manifestLines = originalReadFileSync(manifest, "utf8").trimEnd().split("\\n");
    const changedPaths = new Set([
      "requirements/QAU002.yml",
      "rules/domains/education/question-authoring.md"
    ]);
    const unchangedLines = manifestLines.filter((line) => !changedPaths.has(line.slice(66)));
    const changedFiles = [
      ["requirements/QAU002.yml", updatedRequirement],
      ["rules/domains/education/question-authoring.md", updatedRule]
    ];
    for (const [relativePath, bytes] of changedFiles) {
      const digest = crypto.createHash("sha256").update(bytes).digest("hex");
      unchangedLines.push(digest + "  " + relativePath);
    }
    const sortedLines = unchangedLines.sort((left, right) =>
      Buffer.compare(Buffer.from(left.slice(66)), Buffer.from(right.slice(66)))
    );
    fs.writeFileSync(manifest, sortedLines.join("\\n") + "\\n");
    fs.writeFileSync(marker, "mutated");
  }
  return result;
};
`;
    writeFile(hookPath, hook);
    const outputsBefore = captureApplyOutputs(fixture);
    const result = runCliStatusWithPreload(
      hookPath,
      ["apply-rules", "--root", fixture.projectRoot],
      { cwd: repoRoot, env: fixture.env }
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Editable source or generated-rules manifest changed");
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(captureApplyOutputs(fixture)).toEqual(outputsBefore);
  }));

itGitWorkspace("check-budget rejects a detached or non-canonical GitHub workspace", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    runGit(["switch", "-c", "task"], { cwd: fixture.workspaceRoot, env: fixture.env });
    const wrongBranch = runCliStatus(["check-budget", "--json", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(wrongBranch.status).not.toBe(0);
    expect(wrongBranch.stderr).toMatch(/non-canonical branch/u);
    runGit(["switch", fixture.defaultBranch], { cwd: fixture.workspaceRoot, env: fixture.env });
    runGit(["checkout", "--detach", "HEAD"], { cwd: fixture.workspaceRoot, env: fixture.env });
    const detached = runCliStatus(["check-budget", "--json", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(detached.status).not.toBe(0);
    expect(detached.stderr).toMatch(/detached HEAD/u);
  })
);

itGitWorkspace(
  "check-budget rejects a GitHub workspace that does not match its configured ref",
  () =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      const rulesetPath = path.join(fixture.projectRoot, "agent-ruleset.json");
      writeFile(
        rulesetPath,
        JSON.stringify(
          { sources: ["github:test-owner/test-repo@missing-ref"], profile: BASE_PROFILE },
          null,
          2
        )
      );
      const result = runCliStatus(["check-budget", "--json", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/not match configured ref|Needed a single revision/u);
      expect(runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: fixture.workspaceRoot })).toBe(
        fixture.defaultBranch
      );
    })
);

itGitWorkspace("apply-rules rejects an over-budget GitHub workspace before pushing", () =>
  withTempRoot((tempRoot) => {
    const fixture = createGithubWorkspaceFixture(tempRoot);
    const rulePath = path.join(fixture.workspaceRoot, "rules", "global", "only.md");
    writeFile(rulePath, `# Too large\n${" x".repeat(10000)}`);
    writeFile(
      path.join(fixture.projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: ["github:test-owner/test-repo"],
          profile: BASE_PROFILE,
          budget: { totalTokens: 8000 }
        },
        null,
        2
      )
    );
    const remoteBefore = getRemoteBranchSha(fixture);
    const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
      cwd: repoRoot,
      env: fixture.env
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Global rules hard budget exceeded/u);
    expect(getRemoteBranchSha(fixture)).toBe(remoteBefore);
    expect(fs.existsSync(path.join(fixture.projectRoot, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(fixture.projectRoot, "CLAUDE.md"))).toBe(false);
  })
);

it("apply-rules dry-run rejects hard-budget overruns without writing outputs", () =>
  withTempRoot((tempRoot) => {
    const home = path.join(tempRoot, "home");
    const projectRoot = path.join(tempRoot, "project");
    const sourceRoot = path.join(tempRoot, "rules-source");
    fs.mkdirSync(projectRoot, { recursive: true });
    writeBaseSource(sourceRoot);
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify(
        {
          sources: [relSource(projectRoot, sourceRoot)],
          profile: BASE_PROFILE,
          budget: { totalTokens: 1 }
        },
        null,
        2
      )
    );
    const result = runCliStatus(["apply-rules", "--dry-run", "--json", "--root", projectRoot], {
      cwd: repoRoot,
      env: createCliEnv(home)
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/Global rules hard budget exceeded/u);
    expect(fs.existsSync(path.join(projectRoot, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".codex", "AGENTS.md"))).toBe(false);
  }));

it("check-budget fails explicitly when a GitHub workspace is absent", () =>
  withTempRoot((tempRoot) => {
    const home = path.join(tempRoot, "home");
    const projectRoot = path.join(tempRoot, "project");
    fs.mkdirSync(projectRoot, { recursive: true });
    writeFile(
      path.join(projectRoot, "agent-ruleset.json"),
      JSON.stringify({ sources: ["github:missing-owner/missing-repo"], profile: BASE_PROFILE })
    );
    writeFile(
      path.join(
        home,
        ".agentsmd",
        "cache",
        "missing-owner",
        "missing-repo",
        "stale",
        "rules",
        "global",
        "cached.md"
      ),
      "# Stale cached rules"
    );
    const result = runCliStatus(["check-budget", "--json", "--root", projectRoot], {
      cwd: repoRoot,
      env: createCliEnv(home)
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/not a directory|Missing directory/u);
    expect(result.stderr).not.toMatch(/totalTokens/u);
  }));

itGitWorkspace("apply-rules preflights every source before pushing any GitHub source", () =>
  withTempRoot((tempRoot) => {
    const firstRoot = path.join(tempRoot, "first");
    const secondRoot = path.join(tempRoot, "second");
    const first = createGithubWorkspaceFixture(firstRoot);
    const second = createGithubWorkspaceFixture(secondRoot);
    const projectRuleset = JSON.parse(
      fs.readFileSync(path.join(first.projectRoot, "agent-ruleset.json"), "utf8")
    );
    projectRuleset.sources.push("github:test-owner/test-repo");
    writeFile(
      path.join(first.projectRoot, "agent-ruleset.json"),
      JSON.stringify(projectRuleset, null, 2)
    );
    writeFile(
      path.join(second.workspaceRoot, "rules", "global", "only.md"),
      `# Over budget\n${" x".repeat(10000)}`
    );
    // Both sources use the same symbolic name, so put the second editable workspace
    // at a distinct repository path and refer to it with a distinct owner.
    const renamedWorkspace = path.join(
      first.home,
      ".agentsmd",
      "workspace",
      "other-owner",
      "test-repo"
    );
    fs.mkdirSync(path.dirname(renamedWorkspace), { recursive: true });
    fs.renameSync(second.workspaceRoot, renamedWorkspace);
    runGit(["remote", "set-url", "origin", second.bareRoot], { cwd: renamedWorkspace });
    projectRuleset.sources[1] = "github:other-owner/test-repo";
    writeFile(
      path.join(first.projectRoot, "agent-ruleset.json"),
      JSON.stringify(projectRuleset, null, 2)
    );
    const remoteBefore = getRemoteBranchSha(first);
    const secondRemoteBefore = getRemoteBranchSha(second);
    const cliEnv = {
      ...first.env,
      GIT_CONFIG_GLOBAL: first.env.GIT_CONFIG_GLOBAL
    };
    // Resolve the second owner's URL to its local bare fixture for any Git access.
    const secondConfig = path.join(first.home, "gitconfig-multi");
    writeFile(
      secondConfig,
      `[url "${first.bareRoot.replace(/\\/gu, "/")}"]\n\tinsteadOf = https://github.com/test-owner/test-repo.git\n` +
        `[url "${second.bareRoot.replace(/\\/gu, "/")}"]\n\tinsteadOf = https://github.com/other-owner/test-repo.git\n`
    );
    cliEnv.GIT_CONFIG_GLOBAL = secondConfig;
    const result = runCliStatus(["apply-rules", "--root", first.projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Global rules hard budget exceeded/u);
    expect(getRemoteBranchSha(first)).toBe(remoteBefore);
    expect(getRemoteBranchSha(second)).toBe(secondRemoteBefore);
    expect(fs.existsSync(path.join(first.projectRoot, "AGENTS.md"))).toBe(false);
  })
);

itGitWorkspace("apply-rules remeasures all fast-forwards before pushing any source", () =>
  withTempRoot((tempRoot) => {
    const firstRoot = path.join(tempRoot, "first");
    const secondRoot = path.join(tempRoot, "second");
    const first = createGithubWorkspaceFixture(firstRoot);
    const second = createGithubWorkspaceFixture(secondRoot);
    const rulesetPath = path.join(first.projectRoot, "agent-ruleset.json");
    const ruleset = JSON.parse(fs.readFileSync(rulesetPath, "utf8"));
    const renamedWorkspace = path.join(
      first.home,
      ".agentsmd",
      "workspace",
      "other-owner",
      "test-repo"
    );
    fs.mkdirSync(path.dirname(renamedWorkspace), { recursive: true });
    fs.renameSync(second.workspaceRoot, renamedWorkspace);
    runGit(["remote", "set-url", "origin", second.bareRoot], { cwd: renamedWorkspace });
    ruleset.sources.push("github:other-owner/test-repo");
    writeFile(rulesetPath, JSON.stringify(ruleset, null, 2));
    const secondConfig = path.join(first.home, "gitconfig-multi");
    writeFile(
      secondConfig,
      `[url "${first.bareRoot.replace(/\\/gu, "/")}"]\n\tinsteadOf = https://github.com/test-owner/test-repo.git\n` +
        `[url "${second.bareRoot.replace(/\\/gu, "/")}"]\n\tinsteadOf = https://github.com/other-owner/test-repo.git\n`
    );
    const cliEnv = { ...first.env, GIT_CONFIG_GLOBAL: secondConfig };
    const firstRemoteBefore = getRemoteBranchSha(first);
    prepareRemoteWriter(second);
    commitFile(
      second.seedRoot,
      "rules/global/only.md",
      `# Remote growth\n${" x".repeat(10000)}`,
      second.env
    );
    runGit(["push", "origin", second.defaultBranch], { cwd: second.seedRoot, env: second.env });
    const secondRemoteBefore = getRemoteBranchSha(second);
    const result = runCliStatus(["apply-rules", "--root", first.projectRoot], {
      cwd: repoRoot,
      env: cliEnv
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Global rules hard budget exceeded/u);
    expect(getRemoteBranchSha(first)).toBe(firstRemoteBefore);
    expect(getRemoteBranchSha(second)).toBe(secondRemoteBefore);
    expect(fs.existsSync(path.join(first.projectRoot, "AGENTS.md"))).toBe(false);
    expect(fs.existsSync(path.join(first.projectRoot, "CLAUDE.md"))).toBe(false);
  })
);

itGitWorkspace(
  "apply-rules rejects an unavailable later source before pushing an earlier source",
  () =>
    withTempRoot((tempRoot) => {
      const fixture = createGithubWorkspaceFixture(tempRoot);
      const rulesetPath = path.join(fixture.projectRoot, "agent-ruleset.json");
      const ruleset = JSON.parse(fs.readFileSync(rulesetPath, "utf8"));
      ruleset.sources.push("github:missing-owner/missing-repo");
      writeFile(rulesetPath, JSON.stringify(ruleset, null, 2));
      const remoteBefore = getRemoteBranchSha(fixture);
      const result = runCliStatus(["apply-rules", "--root", fixture.projectRoot], {
        cwd: repoRoot,
        env: fixture.env
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/Missing directory/u);
      expect(getRemoteBranchSha(fixture)).toBe(remoteBefore);
      expect(fs.existsSync(path.join(fixture.projectRoot, "AGENTS.md"))).toBe(false);
      expect(fs.existsSync(path.join(fixture.projectRoot, "CLAUDE.md"))).toBe(false);
    })
);
