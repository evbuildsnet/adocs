import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveCommonGitDirectory, resolveGitPath } from "./git";

export const OVERRIDE_STATE_VERSION = 1 as const;

export type OverrideState = {
  version: typeof OVERRIDE_STATE_VERSION;
  scopePath: string;
  trackedTargets: string[];
  preexistingSkipWorktreeTargets: string[];
  writtenPaths: string[];
  excludeEntries: string[];
};

function getStateDirectory(repositoryRoot: string): string {
  return resolveGitPath(repositoryRoot, "adocs");
}

function getStateFileName(scopePath: string): string {
  const digest = createHash("sha256").update(scopePath).digest("hex").slice(0, 16);
  return `${digest}.json`;
}

export function getOverrideStatePath(repositoryRoot: string, scopePath: string): string {
  return path.join(getStateDirectory(repositoryRoot), getStateFileName(scopePath));
}

function isOverrideState(value: unknown): value is OverrideState {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<OverrideState>;
  const validStrings = (entries: unknown): entries is string[] => Array.isArray(entries)
    && entries.every((entry) => typeof entry === "string" && !/[\r\n]/.test(entry));
  return candidate.version === OVERRIDE_STATE_VERSION
    && typeof candidate.scopePath === "string"
    && !/[\r\n]/.test(candidate.scopePath)
    && validStrings(candidate.trackedTargets)
    && validStrings(candidate.preexistingSkipWorktreeTargets)
    && validStrings(candidate.writtenPaths)
    && validStrings(candidate.excludeEntries);
}

async function readStateFile(filePath: string): Promise<OverrideState | undefined> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
    if (!isOverrideState(parsed)) {
      throw new Error(`Unsupported adocs override state: ${filePath}`);
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export async function readOverrideState(repositoryRoot: string, scopePath: string): Promise<OverrideState | undefined> {
  const state = await readStateFile(getOverrideStatePath(repositoryRoot, scopePath));
  if (state && state.scopePath !== scopePath) {
    throw new Error(`Adocs override state scope mismatch: expected ${scopePath}, found ${state.scopePath}`);
  }
  return state;
}

export async function listOverrideStates(repositoryRoot: string): Promise<OverrideState[]> {
  return readStates(getStateDirectory(repositoryRoot));
}

async function readStates(directory: string): Promise<OverrideState[]> {
  let names: string[];

  try {
    names = await fs.readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const states = await Promise.all(
    names.filter((name) => name.endsWith(".json")).map((name) => readStateFile(path.join(directory, name))),
  );
  return states.filter((state): state is OverrideState => state !== undefined);
}

export async function writeOverrideState(repositoryRoot: string, state: OverrideState): Promise<void> {
  const filePath = getOverrideStatePath(repositoryRoot, state.scopePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await fs.rename(temporaryPath, filePath);
}

export async function removeOverrideState(repositoryRoot: string, scopePath: string): Promise<void> {
  const filePath = getOverrideStatePath(repositoryRoot, scopePath);
  await fs.rm(filePath, { force: true });

  try {
    await fs.rmdir(path.dirname(filePath));
  } catch (error) {
    if (!(["ENOENT", "ENOTEMPTY"] as string[]).includes((error as NodeJS.ErrnoException).code ?? "")) {
      throw error;
    }
  }
}

// Only info/exclude is shared. A scope in another checkout can have the
// same name, so replace the current checkout's contribution by directory.
export async function sharedExcludeEntries(
  repositoryRoot: string,
  scopePath: string,
  replacement: string[] = [],
): Promise<string[]> {
  const common = resolveCommonGitDirectory(repositoryRoot);
  const current = getStateDirectory(repositoryRoot);
  const linked = path.join(common, "worktrees");
  const worktrees = await fs.readdir(linked, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const directories = [
    path.join(common, "adocs"),
    ...worktrees.filter((entry) => entry.isDirectory()).map((entry) => path.join(linked, entry.name, "adocs")),
  ];
  const entries = new Set(replacement);
  for (const directory of directories) {
    for (const state of await readStates(directory)) {
      if (directory === current && state.scopePath === scopePath) continue;
      for (const entry of state.excludeEntries) entries.add(entry);
    }
  }
  return [...entries].sort();
}

// Serialize the whole read/modify/write sequence, including the manifest
// snapshot. Multiple agents may initialize worktrees at the same time.
export async function withOverrideLock<T>(root: string, dryRun: boolean | undefined, action: () => Promise<T>): Promise<T> {
  if (dryRun) return action();
  const lock = path.join(resolveCommonGitDirectory(root), "adocs.lock");
  const deadline = Date.now() + 10_000;
  while (true) {
    try {
      await fs.mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for adocs lock: ${lock}`);
      await delay(50);
    }
  }
  try {
    return await action();
  } finally {
    await fs.rmdir(lock);
  }
}
