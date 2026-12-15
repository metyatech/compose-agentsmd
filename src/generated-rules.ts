import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const MANIFEST_PATH = "generated-rules.sha256";
const DOORSTOP_PATHS = [
  "requirements/.doorstop.yml",
  "tools/publish_question_requirements.py",
  "tools/requirements-doorstop.txt"
];
const DOORSTOP_MARKERS = DOORSTOP_PATHS;

export type GeneratedRulesSnapshot = {
  sourceRoot: string;
  manifestHash: string | null;
  files: Array<{ path: string; rawHash: string; normalizedHash: string }>;
  requirementPaths: string[];
};

type ManifestEntry = { hash: string; path: string };

const hash = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const sortPaths = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));

const isMissing = (error: unknown): boolean =>
  error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";

const fail = (sourceRoot: string, relativePath: string, reason: string): never => {
  const location = relativePath ? ` at ${JSON.stringify(relativePath)}` : "";
  throw new Error(
    `Generated-rules manifest validation failed for ${sourceRoot}${location}: ${reason}. ` +
      `See ${path.join(sourceRoot, "README.md")}; edit canonical inputs, regenerate generated views and generated-rules.sha256, verify, and commit the changes before running apply-rules.`
  );
};

const getSafePathStat = (
  sourceRoot: string,
  relativePath: string,
  expected: "file" | "directory",
  optional = false
): fs.Stats | null => {
  const components = relativePath.split("/");
  let currentPath = sourceRoot;
  let currentStat: fs.Stats;

  try {
    currentStat = fs.lstatSync(currentPath);
  } catch (error) {
    if (optional && isMissing(error)) return null;
    throw error;
  }
  // A configured source root may itself be a junction; links below that root
  // remain rejected while covered paths are checked component by component.
  if (currentStat.isSymbolicLink()) {
    try {
      currentPath = fs.realpathSync(currentPath);
      currentStat = fs.lstatSync(currentPath);
    } catch (error) {
      if (optional && isMissing(error)) return null;
      throw error;
    }
  }
  if (!currentStat.isDirectory()) {
    fail(
      sourceRoot,
      relativePath,
      "source root or a covered path ancestor is not a regular directory"
    );
  }

  for (let index = 0; index < components.length; index += 1) {
    currentPath = path.join(currentPath, components[index] ?? "");
    try {
      currentStat = fs.lstatSync(currentPath);
    } catch (error) {
      if (optional && isMissing(error)) return null;
      if (isMissing(error)) fail(sourceRoot, relativePath, "file or path ancestor is missing");
      throw error;
    }
    const finalComponent = index === components.length - 1;
    if (currentStat.isSymbolicLink()) {
      fail(sourceRoot, relativePath, "covered path or ancestor is a symlink or junction");
    }
    if (finalComponent) {
      if (expected === "file" && !currentStat.isFile()) {
        fail(sourceRoot, relativePath, "covered path is not a regular file");
      }
      if (expected === "directory" && !currentStat.isDirectory()) {
        fail(sourceRoot, relativePath, "covered path is not a regular directory");
      }
    } else if (!currentStat.isDirectory()) {
      fail(sourceRoot, relativePath, "covered path ancestor is not a regular directory");
    }
  }

  return currentStat;
};

const validateRelativePath = (sourceRoot: string, value: string): string[] => {
  if (
    !value ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes(":") ||
    /\p{Cc}/u.test(value) ||
    Buffer.from(value, "utf8").toString("utf8") !== value
  ) {
    fail(
      sourceRoot,
      value,
      "path must be canonical UTF-8 repository-relative text using forward slashes"
    );
  }

  const components = value.split("/");
  if (
    components.some((component) => !component || component === "." || component === "..") ||
    path.posix.isAbsolute(value)
  ) {
    fail(sourceRoot, value, "path contains an empty, absolute, or noncanonical component");
  }
  return components;
};

const decodeUtf8 = (sourceRoot: string, relativePath: string, bytes: Buffer): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return fail(sourceRoot, relativePath, "file is not valid UTF-8");
  }
};

const walkRequirements = (sourceRoot: string): string[] => {
  const rootStat = getSafePathStat(sourceRoot, "requirements", "directory", true);
  if (!rootStat) return [];

  const files: string[] = [];
  const walk = (relativeDirectory: string): void => {
    const directoryPath = relativeDirectory
      ? path.join(sourceRoot, ...relativeDirectory.split("/"))
      : sourceRoot;
    const entries = fs.readdirSync(directoryPath, { withFileTypes: true });
    for (const entry of entries) {
      const relativePath = `${relativeDirectory ? `${relativeDirectory}/` : ""}${entry.name}`;
      validateRelativePath(sourceRoot, relativePath);
      const stat = getSafePathStat(
        sourceRoot,
        relativePath,
        entry.isDirectory() ? "directory" : "file"
      );
      if (!stat) continue;
      if (stat.isDirectory()) {
        walk(relativePath);
      } else if (stat.isFile()) {
        files.push(relativePath);
      } else {
        fail(sourceRoot, relativePath, "requirements tree contains a non-regular file");
      }
    }
  };

  walk("requirements");
  files.sort(sortPaths);
  const seen = new Set<string>();
  for (const file of files) {
    const key = file.toLowerCase();
    if (seen.has(key))
      fail(sourceRoot, file, "requirements tree contains a case-insensitive path collision");
    seen.add(key);
  }
  return files;
};

const parseManifest = (sourceRoot: string, bytes: Buffer): ManifestEntry[] => {
  const text = decodeUtf8(sourceRoot, MANIFEST_PATH, bytes).replace(/\r\n/gu, "\n");
  if (text.includes("\r") || !text.endsWith("\n") || text.endsWith("\n\n")) {
    fail(sourceRoot, MANIFEST_PATH, "manifest must use LF lines and exactly one terminal LF");
  }

  const lines = text.slice(0, -1).split("\n");
  const entries: ManifestEntry[] = [];
  const exactPaths = new Set<string>();
  const foldedPaths = new Set<string>();
  let previousPath: string | undefined;
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  (.+)$/u.exec(line);
    const checksum =
      match?.[1] ?? fail(sourceRoot, MANIFEST_PATH, "manifest contains a malformed checksum line");
    const entryPath =
      match?.[2] ?? fail(sourceRoot, MANIFEST_PATH, "manifest contains a malformed checksum line");
    validateRelativePath(sourceRoot, entryPath);
    if (exactPaths.has(entryPath))
      fail(sourceRoot, entryPath, "manifest contains a duplicate path");
    const foldedPath = entryPath.toLowerCase();
    if (foldedPaths.has(foldedPath)) {
      fail(sourceRoot, entryPath, "manifest contains a case-insensitive path collision");
    }
    if (previousPath !== undefined && sortPaths(previousPath, entryPath) >= 0) {
      fail(sourceRoot, entryPath, "manifest paths are not in strict UTF-8 lexical order");
    }
    exactPaths.add(entryPath);
    foldedPaths.add(foldedPath);
    previousPath = entryPath;
    entries.push({ hash: checksum, path: entryPath });
  }
  if (entries.length === 0)
    fail(sourceRoot, MANIFEST_PATH, "manifest contains no checksum entries");
  return entries;
};

export const isDoorstopProducer = (sourceRoot: string): boolean =>
  DOORSTOP_MARKERS.some((relativePath) => getSafePathStat(sourceRoot, relativePath, "file", true));

export const validateGeneratedRules = (sourceRoot: string): GeneratedRulesSnapshot => {
  const manifestStat = getSafePathStat(sourceRoot, MANIFEST_PATH, "file", true);
  const markerPaths = DOORSTOP_MARKERS.map((relativePath) =>
    getSafePathStat(sourceRoot, relativePath, "file", true)
  );
  const doorstopProducer = markerPaths.some(Boolean);
  if (!manifestStat) {
    if (doorstopProducer) {
      fail(
        sourceRoot,
        MANIFEST_PATH,
        "manifest is required for the recognized Doorstop producer source"
      );
    }
    return { sourceRoot, manifestHash: null, files: [], requirementPaths: [] };
  }

  const manifestBytes = fs.readFileSync(path.join(sourceRoot, MANIFEST_PATH));
  const entries = parseManifest(sourceRoot, manifestBytes);
  const entryPaths = new Set(entries.map((entry) => entry.path));
  const requirementPaths = walkRequirements(sourceRoot);
  const declaredRequirements = entries
    .map((entry) => entry.path)
    .filter((entryPath) => entryPath.startsWith("requirements/"))
    .sort(sortPaths);
  if (
    requirementPaths.length !== declaredRequirements.length ||
    requirementPaths.some((entryPath, index) => entryPath !== declaredRequirements[index])
  ) {
    fail(
      sourceRoot,
      "requirements/",
      "manifest does not exactly cover the regular requirements tree"
    );
  }

  const files: GeneratedRulesSnapshot["files"] = [];
  for (const entry of entries) {
    getSafePathStat(sourceRoot, entry.path, "file");
    const bytes = fs.readFileSync(path.join(sourceRoot, ...entry.path.split("/")));
    const text = decodeUtf8(sourceRoot, entry.path, bytes);
    const normalizedHash = hash(Buffer.from(text.replace(/\r\n/gu, "\n"), "utf8"));
    if (normalizedHash !== entry.hash) {
      fail(sourceRoot, entry.path, "SHA-256 does not match the manifest");
    }
    files.push({ path: entry.path, rawHash: hash(bytes), normalizedHash });
  }

  if (!entries.some((entry) => entry.path.startsWith("rules/") && entry.path.endsWith(".md"))) {
    fail(sourceRoot, MANIFEST_PATH, "manifest must cover at least one generated rules/*.md path");
  }

  if (doorstopProducer) {
    for (let index = 0; index < DOORSTOP_PATHS.length; index += 1) {
      const requiredPath = DOORSTOP_PATHS[index] ?? "";
      if (!markerPaths[index]) {
        fail(
          sourceRoot,
          requiredPath,
          "required Doorstop generator or dependency input is missing"
        );
      }
      if (!entryPaths.has(requiredPath)) {
        fail(
          sourceRoot,
          requiredPath,
          "manifest does not cover a required Doorstop generator or dependency input"
        );
      }
    }

    const rulePaths = entries
      .map((entry) => entry.path)
      .filter((entryPath) => entryPath.startsWith("rules/") && entryPath.endsWith(".md"));
    const rationalePaths = entries
      .map((entry) => entry.path)
      .filter((entryPath) => entryPath.startsWith("rationale/") && entryPath.endsWith(".md"));
    const ruleSet = new Set(rulePaths);
    if (
      !rationalePaths.some((rationalePath) =>
        ruleSet.has(`rules/${rationalePath.slice("rationale/".length)}`)
      )
    ) {
      fail(
        sourceRoot,
        MANIFEST_PATH,
        "manifest must cover a corresponding rules and rationale Markdown pair"
      );
    }
    for (const rationalePath of rationalePaths) {
      const matchingRule = `rules/${rationalePath.slice("rationale/".length)}`;
      if (!ruleSet.has(matchingRule)) {
        fail(sourceRoot, rationalePath, `rationale view has no matching ${matchingRule} rule view`);
      }
    }
  }

  return {
    sourceRoot,
    manifestHash: hash(manifestBytes),
    files,
    requirementPaths
  };
};
