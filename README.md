# Compose AGENTS.md

This repository contains CLI tooling for composing repository-local and user-global agent instruction files from modular rule sets.

## Compatibility

- Node.js >= 20

## Release notes

See `CHANGELOG.md` for release notes.

It is intended to be used together with shared rule modules such as the public `agent-rules` repository.

## Install (global CLI)

After publishing to npm, install globally:

```sh
npm install -g compose-agentsmd
```

This provides the `compose-agentsmd` command.

## Concepts

- `sources` is the ordered list of rules sources to read. Each entry is a
  `github:owner/repo@ref` reference or a local path.
- `profile` is the name of a rule bundle. Profiles are defined by each source
  in its own `agent-profiles.json`, not by the consuming repository.
- A profile selects which rule domains (`rules/domains/<domain>`) are composed.
  The consuming repository never lists domains directly, and never enumerates
  extra or local rule files.

## Compose

From each project root, run:

```sh
compose-agentsmd
```

The tool reads `agent-ruleset.json` from the given root directory (default: current working directory), and writes the repository-local output file specified by the ruleset. If `output` is omitted, it defaults to `AGENTS.md`.

By default, compose also writes a `CLAUDE.md` companion file containing an `@...` import pointing to the primary output file. You can disable this with `claude.enabled: false` in the ruleset.

Compose always writes each source's `rules/global` to these user-global instruction files with the same composed content:

- `~/.codex/AGENTS.md`
- `~/.config/opencode/AGENTS.md`
- `~/.claude/CLAUDE.md`
- `~/.gemini/GEMINI.md`
- `~/.copilot/copilot-instructions.md`

Repository-local `AGENTS.md` contains the tool rules plus only the repository-facing rules selected by the profile. Global rules are not embedded into each repository output.

When a local source points to its Git repository's own `rules` directory (or repository root) and its `origin` is a GitHub repository, user-global rules resolve from that repository's current remote default branch HEAD. The local checkout still supplies `agent-profiles.json` and repository-domain rules. Remote resolution errors stop composition before outputs are written. Explicit `github:owner/repo@ref` sources and local sources without a GitHub origin keep their configured behavior.

Each composed rule section is prefixed with the source file path that produced it.

When compose changes files, the CLI prints diffs for both repository outputs and global outputs. This works even when the project is not under git. `--quiet` suppresses this output. With `--json`, the stable machine-readable `changes` array contains one per-output change, including its status and updated-file patch, so consumers never need to parse human-readable stdout.

## Check

Verify that the generated repository outputs are up to date without writing anything:

```sh
compose-agentsmd check
```

`check` composes the desired repository outputs in memory and compares them to the files on disk. It compares `AGENTS.md` and, when `claude.enabled` is true, the Claude companion (`CLAUDE.md`). It never writes files and never inspects the user-global outputs.

- Exit code `0`: repository outputs match.
- Exit code `1`: at least one repository output is stale. The command lists which outputs are stale.

## Setup (init)

For a project that does not have a ruleset yet, bootstrap one with `init`:

```sh
compose-agentsmd init --root path/to/project --yes
```

Defaults:

- `sources`: `["github:owner/repo"]`
- `profile`: `node-cli`
- `claude`: `{ "enabled": true, "output": "CLAUDE.md" }`
- `output`: `AGENTS.md`

Pass `--profile <name>` to set the profile. Use `--dry-run` to preview actions, `--force` to overwrite existing repository output files, and `--compose` to generate instruction files immediately.

## Updating shared rules

For GitHub sources, the tool keeps two locations:

- Cache: `~/.agentsmd/cache/<owner>/<repo>/<ref>/` (read-only, used for compose)
- Workspace: `~/.agentsmd/workspace/<owner>/<repo>/` (editable)

Update flow:

```sh
compose-agentsmd edit-rules
# edit canonical source files in the workspace
compose-agentsmd apply-rules
```

`edit-rules` prepares (or reuses) a writable canonical workspace for each source, then prints the workspace path, rules directory, and editable global-rule budget. The budget uses `o200k_base` to count the complete composed global output, including provenance headers, ordering, separators, and the lint header. It reports the actual workspace-provenance count and a canonical local-test-style count using absolute editable source roots; the effective hard-gate count is the larger of those two exact compositions. This conservative comparison keeps editable-source measurements aligned with the canonical agent-rules hard-limit test. Its hard limit defaults to 8,000 tokens. The soft operating target is 87.5% of the configured hard limit (7,000 at the default), with the difference reserved as growth headroom. The soft target is advisory; only exceeding the hard limit blocks `apply-rules`. At exactly the hard limit, editing succeeds and reports `NO HEADROOM` with a recommendation to plan removal of overlap before adding global rules. Use `--json` for machine-readable workspace and budget fields, including `actualTokens`, `canonicalTokens`, and effective `totalTokens`.

When a source uses the Doorstop question-authoring projection, `edit-rules` points to that workspace's README and identifies the requirement YAML files as canonical inputs. Edit those inputs, generate the rule and rationale Markdown views plus `generated-rules.sha256`, run the source README verifier, then commit the inputs and generated files before `apply-rules`. Do not edit the generated Markdown or manifest directly. Ordinary sources continue to use their canonical rule files; commit changes before `apply-rules`, which pushes GitHub workspaces as needed.

Both `github:owner/repo` and `github:owner/repo@latest` use the remote default branch HEAD for workspace editing and composition; they never select a semver tag automatically. Do not create a task branch in the workspace. A clean branch with no commits absent from canonical is switched to the canonical branch; dirty, detached, diverged, or commit-bearing non-canonical branches are blocked without rewriting or hiding local commits. `apply-rules` requires a clean workspace on the canonical branch, fast-forwards it when it is behind, blocks non-canonical or diverged state, and pushes to the resolved default branch. An explicit ref such as `github:owner/repo@v1.2.3`, `github:owner/repo@release`, or `github:owner/repo@<commit>` uses that configured ref for composition. For local-path sources, `edit-rules` points to the local workspace and `apply-rules` skips the push.

Check the current editable files repeatedly while editing:

```sh
compose-agentsmd check-budget --root path/to/project
compose-agentsmd check-budget --root path/to/project --json
```

`check-budget` counts current local source files or canonical GitHub workspaces, including uncommitted edits. For GitHub sources it validates the configured canonical branch/ref without fetching, then reads the editable workspace. It does not clone, fetch, push, generate output files, or fall back to a stale cache. A missing, detached, non-canonical, or incompatible workspace is an error. The JSON budget labels both exact counts: `actualTokens` uses the real source provenance, `canonicalTokens` renders the same bytes as a local absolute source from a stable temporary project root, and `totalTokens` is their maximum.

`check` verifies repository outputs from the configured source snapshots without resolving GitHub origins for user-global output.

Before budget measurement or source preparation, `apply-rules` checks each editable source that has a `generated-rules.sha256` manifest. It repeats the check after all GitHub workspaces have been fetched and fast-forwarded, before any push or instruction output write. Any distinct global-source snapshot used for output composition is checked too. A later invalid source therefore blocks pushes for earlier sources. The final comparison also detects changes to the validated manifest bytes, covered files, and the exact `requirements/` file set during the final budget preflight.

The manifest uses sorted `sha256sum` lines with lower-case SHA-256 hashes and repository-relative forward-slash paths. Hashes cover UTF-8 text with CRLF normalized to LF; other content is unchanged. For a source with a manifest, every declared file must exist as a regular file, and the manifest must cover the complete `requirements/` tree. Doorstop sources require the manifest and their generator/dependency inputs, generated rule view, and matching rationale view. Sources without a manifest keep their existing behavior unless they are recognized as Doorstop sources, in which case a missing manifest is an error.

This compose-side check detects accidental staleness only. It reads the manifest and covered files without executing source repository scripts; it does not authenticate the manifest or prove semantic equivalence. Source CI remains responsible for running its generator and independently checking the exact generated projection. On failure, use `edit-rules` to locate the source workspace, follow its README to edit canonical inputs, regenerate the views and manifest, run its verifier, and commit the changes before retrying `apply-rules`.

`apply-rules --dry-run` performs the same initial manifest validation and reports a prospective editable-workspace preview without cloning, fetching, checking out, merging, pushing, changing branches, or writing repository or user-global files. Successful JSON output keeps its existing shape. For a local source backed by a GitHub origin, the preview uses its local `rules/global` files; actual apply and ordinary compose use remote default HEAD. It requires all configured GitHub workspaces to already exist and be readable. Editing source files never commits them automatically.

This source-selection correction changes generated global content for GitHub-backed local sources without changing the CLI or ruleset schema. It is a behavior fix for the existing major-version line; normal release preparation must still bump package metadata and the changelog before publishing.

In this repository, `AGENTS.md` and `CLAUDE.md` are canonical compose-generated outputs. Refresh them with `npm run compose -- --refresh`; never discard their generated diffs. The pre-commit hook only stages refreshed `AGENTS.md` and `CLAUDE.md` files. The pre-push hook checks generated output freshness and blocks pushes when outputs are stale. Run `npm run verify` explicitly as the final verification before committing; CI runs the same full verification.

## Project ruleset format

Ruleset files accept JSON with `//` or `/* */` comments.

```jsonc
{
  // Rules sources. Each entry is github:owner/repo@ref or a local path.
  "sources": ["github:metyatech/agent-rules"],
  // Profile name defined by a source's agent-profiles.json.
  "profile": "node-cli",
  // Optional Claude Code repository companion output.
  "claude": {
    "enabled": true,
    "output": "CLAUDE.md"
  },
  // Repository output file name.
  "output": "AGENTS.md"
}
```

Overlay example (a private source layered on top of a public one):

```jsonc
{
  "sources": ["github:metyatech/agent-rules", "github:metyatech/agent-rules-private"],
  "profile": "course-docs",
  "output": "AGENTS.md"
}
```

Ruleset keys:

- `sources` (required): non-empty ordered list of rules sources. Each entry is `github:owner/repo@ref` or a local path.
- `profile` (required): profile name. It must be defined by at least one source's `agent-profiles.json`.
- `budget` (optional): global-rule budget thresholds in `o200k_base` tokens.
- `budget.totalTokens` (optional): hard total token budget for the composed global instruction output (defaults to `8000`). Exceeding this is reported as a budget violation.
- `budget.moduleTokens` (optional): per-module advisory threshold for each composed global rule section (defaults to `800`). Crossing this is **not** a violation; it triggers a review prompt to check whether the listed modules contain procedural content that should move to skills (procedures belong in skills, not rules).
- `claude` (optional): repository companion settings for Claude Code.
- `claude.enabled` (optional): enable/disable companion generation (defaults to `true`).
- `claude.output` (optional): companion file path (defaults to `CLAUDE.md`).
- `output` (optional): repository output file name (defaults to `AGENTS.md`).

When the composed global instruction output exceeds the total budget, the CLI emits a `⚠ Global rules budget exceeded` warning to `stderr`. When any module crosses the per-module advisory threshold, the CLI emits a separate `ℹ Modules over per-module review threshold` advisory to `stderr`. Both can be suppressed with `--quiet`. The machine-readable `--json` output includes `budget.totalExceeded`, `budget.moduleReviewTriggered`, the tokenizer name, total token count, and any over-threshold modules.

### Profile manifest (`agent-profiles.json`)

Each rules source may place an `agent-profiles.json` at its root (next to `rules/`). It maps profile names to the domains that a consuming repository selects by naming the profile:

```json
{
  "profiles": {
    "course-docs": {
      "domains": ["education", "course-docs"]
    },
    "node-cli": {
      "domains": ["node", "agent-tooling"]
    }
  }
}
```

Resolution rules:

- Sources are read in declared order.
- A source without `agent-profiles.json`, or whose manifest lacks the requested profile, is skipped for profile resolution.
- If no source defines the requested profile, compose fails.
- For each source that defines the profile, its `rules/domains/<domain>` folders are composed in the manifest's declared domain order.
- Sources are composed in source order. When the same domain appears in multiple sources, each source's content is included (no de-duplication), which enables public + overlay layering.
- A missing domain directory is an error, not a silent skip.

### Ruleset schema validation

`compose-agentsmd` validates rulesets against `agent-ruleset.schema.json` on every run. If the ruleset does not conform to the schema, the tool exits with a schema error. The legacy `source`, `domains`, and `extra` keys are no longer accepted.

### Upgrade from 7.3

Before upgrading to 8.0, remove `global: true` or `global: false` from every
ruleset and remove `--no-global` from scripts and command invocations. Version
7.3 works with the key omitted. Version 8 always generates user-global files;
if an old ruleset still contains a boolean `global`, it ignores that value and
prints one migration warning per ruleset on standard error for that invocation.
The CLI does not rewrite the ruleset, and `--quiet` suppresses the warning.
Invalid non-boolean values still fail validation. The public JSON Schema rejects
`global` even when it is boolean; the runtime adapter exists only to make
upgrading old input files safe.

### Cache

Remote sources are cached under `~/.agentsmd/cache/<owner>/<repo>/<ref>/`. Use `--refresh` to re-fetch or `--clear-cache` to remove cached rules.

### Optional arguments

- `--root <path>`: project root (defaults to current working directory)
- `--ruleset <path>`: only compose a single ruleset file
- `--ruleset-name <name>`: override the ruleset filename (default: `agent-ruleset.json`)
- `--refresh`: refresh cached remote rules
- `--clear-cache`: remove cached remote rules and exit
- `--version` / `-V`: show version and exit
- `--verbose` / `-v`: show verbose diagnostics
- `--profile <name>`: profile name for `init`
- `--output <file>`: repository output filename for `init`
- `--compose`: compose repository and user-global instruction files after `init`
- `--dry-run`: show plan without writing files
- `--yes`: skip init confirmation prompt
- `--force`: overwrite existing files during init
- `check`: verify generated repository outputs are current
- `edit-rules`: prepare or locate a writable rules workspace
- `check-budget`: measure the current editable global-rule budget; supports `--root` and `--json`
- `apply-rules`: preflight the editable budget, push workspace changes (if GitHub source), and regenerate rules; `--dry-run` has no Git or file mutations
- `init`: generate a new ruleset

## Development

```sh
npm install
npm run verify
```

The full verification command runs ESLint, formatting checks, the test suite, and generated-output freshness checks with a single TypeScript build.

## Overview

This repository contains the compose-agentsmd project.

## Documentation

- [CHANGELOG.md](CHANGELOG.md)
- [CONTRIBUTING.md](CONTRIBUTING.md)
- [LICENSE](LICENSE)
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
