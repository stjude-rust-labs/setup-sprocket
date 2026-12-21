import { execFile } from 'node:child_process';
import { access, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as cache from '@actions/cache';
import * as core from '@actions/core';
import * as toolCache from '@actions/tool-cache';

import type { BranchRevision } from './branch.js';
import { REPOSITORY_URL } from './github.js';
import type { Platform } from './platform.js';

const executeFile = promisify(execFile);
/**
 * Bump to invalidate every persisted branch build, for example when the cached
 * directory layout changes.
 */
const PERSISTENT_CACHE_SCHEMA = 'v1';
const SOURCE_VERSION_PATTERN =
  /^sprocket\s+v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?=$|[\s+-])/;

/** A source installation and the package version reported by its executable. */
export interface SourceInstallation {
  /** Absolute path to the cache entry root directory. */
  readonly directory: string;
  /** Absolute path to the cached Sprocket executable. */
  readonly executablePath: string;
  /** The normalized package version reported by `sprocket --version`. */
  readonly version: string;
  /** Whether the build came from a cache instead of being compiled. */
  readonly cacheHit: boolean;
}

/** Options that control how a source revision is installed. */
export interface SourceInstallOptions {
  /**
   * Whether to restore and save builds with the Actions cache service, so they
   * are reused across jobs and workflow runs on GitHub-hosted runners.
   */
  readonly persistentCache: boolean;
}

/** Side-effecting source installation collaborators. */
export interface SourceInstallDependencies {
  /** Looks up a previously cached tool directory; returns an empty string on cache miss. */
  find(tool: string, version: string, architecture: string): string;
  /** Persists a directory in the Actions tool cache and returns the cached directory path. */
  cacheDir(
    sourceDirectory: string,
    tool: string,
    version: string,
    architecture: string,
  ): Promise<string>;
  /**
   * Creates an empty Cargo install root at a stable path. The Actions cache
   * records absolute paths, so the path must be the same in every run.
   */
  makeWorkDirectory(): Promise<string>;
  /** Removes a directory tree after installation succeeds or fails. */
  removeDirectory(path: string): Promise<void>;
  /** Verifies that a path exists. */
  access(path: string): Promise<void>;
  /** Runs a command and returns its standard output. */
  execute(file: string, arguments_: readonly string[]): Promise<string>;
  /** Logs a source-installation milestone. */
  info(message: string): void;
  /** Logs a non-fatal problem, such as a failed persistent cache operation. */
  warning(message: string): void;
  /** Reports whether the Actions cache service is available on this runner. */
  isPersistentCacheAvailable(): boolean;
  /** Restores `paths` from the Actions cache; resolves to the key on a hit. */
  restoreCache(paths: string[], key: string): Promise<string | undefined>;
  /** Saves `paths` to the Actions cache under `key`. */
  saveCache(paths: string[], key: string): Promise<number>;
}

const defaultDependencies: SourceInstallDependencies = {
  find: toolCache.find,
  cacheDir: toolCache.cacheDir,
  async makeWorkDirectory(): Promise<string> {
    const path = join(
      process.env.RUNNER_TEMP ?? tmpdir(),
      'setup-sprocket-source',
    );
    await rm(path, { recursive: true, force: true });
    await mkdir(path, { recursive: true });
    return path;
  },
  removeDirectory: (path) => rm(path, { recursive: true, force: true }),
  access,
  async execute(file, arguments_): Promise<string> {
    const result = await executeFile(file, arguments_);
    return result.stdout;
  },
  info: core.info,
  warning: core.warning,
  isPersistentCacheAvailable: cache.isFeatureAvailable,
  restoreCache: (paths, key) => cache.restoreCache(paths, key),
  saveCache: (paths, key) => cache.saveCache(paths, key),
};

/** Returns the Actions cache key for a source revision and platform. */
export function persistentCacheKey(
  revision: BranchRevision,
  platform: Platform,
): string {
  return `setup-sprocket-${PERSISTENT_CACHE_SCHEMA}-branch-${revision.commitSha}-${platform.target}`;
}

/** Extracts and normalizes the package version from `sprocket --version`. */
export function parseSprocketVersion(output: string): string {
  const value = output.trim();
  const match = SOURCE_VERSION_PATTERN.exec(value);
  if (match === null) {
    throw new Error(
      `Could not determine the installed Sprocket version from ${JSON.stringify(value)}.`,
    );
  }

  const [, major, minor, patch] = match;
  if (major === undefined || minor === undefined || patch === undefined) {
    throw new Error(
      `Could not determine the installed Sprocket version from ${JSON.stringify(value)}.`,
    );
  }
  return `v${Number(major)}.${Number(minor)}.${Number(patch)}`;
}

/**
 * Builds, caches, and smoke-tests an immutable Sprocket source revision.
 *
 * Looks in the runner's tool cache first, then (when enabled and available) in
 * the Actions cache, and only builds from source when both miss. Fresh builds
 * are saved to both. Actions cache failures are logged as warnings and never
 * fail the installation, because the cache is an optimization.
 */
export async function installSource(
  revision: BranchRevision,
  platform: Platform,
  options: SourceInstallOptions = { persistentCache: true },
  dependencies: SourceInstallDependencies = defaultDependencies,
): Promise<SourceInstallation> {
  const cacheVersion = `0.0.0-branch.${revision.commitSha}`;
  dependencies.info(
    `Checking cache for Sprocket branch \`${revision.name}\` at \`${revision.commitSha}\` for target \`${platform.target}\`.`,
  );
  let directory = dependencies.find('sprocket', cacheVersion, platform.target);
  let cacheHit = directory !== '';

  if (cacheHit) {
    dependencies.info(
      `Using cached Sprocket branch \`${revision.name}\` from \`${directory}\`.`,
    );
  } else {
    const root = await dependencies.makeWorkDirectory();
    try {
      const binDirectory = join(root, 'bin');
      const key = persistentCacheKey(revision, platform);
      const usePersistentCache =
        options.persistentCache && dependencies.isPersistentCacheAvailable();

      if (usePersistentCache) {
        cacheHit = await restorePersistentBuild(
          binDirectory,
          key,
          platform,
          dependencies,
        );
      }

      if (!cacheHit) {
        dependencies.info(
          `No cached build found for commit \`${revision.commitSha}\`; building from source.`,
        );
        await buildFromSource(revision, platform, root, dependencies);
      }

      dependencies.info(
        `Caching source build for commit \`${revision.commitSha}\`.`,
      );
      directory = await withContext(
        `Failed to cache Sprocket branch ${revision.name} at ${revision.commitSha}`,
        () =>
          dependencies.cacheDir(
            binDirectory,
            'sprocket',
            cacheVersion,
            platform.target,
          ),
      );

      if (usePersistentCache && !cacheHit) {
        await savePersistentBuild(binDirectory, key, dependencies);
      }
    } finally {
      await dependencies.removeDirectory(root);
    }
  }

  const executablePath = join(directory, platform.executable);
  dependencies.info(`Verifying executable \`${executablePath}\`.`);
  const output = await withContext(
    `Installed Sprocket branch ${revision.name} at ${revision.commitSha} did not run`,
    () => dependencies.execute(executablePath, ['--version']),
  );
  const version = await withContext(
    `Installed Sprocket branch ${revision.name} at ${revision.commitSha} did not report a valid version`,
    () => parseSprocketVersion(output),
  );
  return {
    directory,
    executablePath,
    version,
    cacheHit,
  };
}

/** Restores a build from the Actions cache; returns whether it is usable. */
async function restorePersistentBuild(
  binDirectory: string,
  key: string,
  platform: Platform,
  dependencies: SourceInstallDependencies,
): Promise<boolean> {
  dependencies.info(
    `Restoring build from the Actions cache with key \`${key}\`.`,
  );
  try {
    if ((await dependencies.restoreCache([binDirectory], key)) === undefined) {
      dependencies.info('No Actions cache entry found.');
      return false;
    }
    await dependencies.access(join(binDirectory, platform.executable));
    dependencies.info('Restored build from the Actions cache.');
    return true;
  } catch (error) {
    dependencies.warning(
      `Could not restore Sprocket from the Actions cache; building from source instead: ${describe(error)}`,
    );
    return false;
  }
}

/** Saves a fresh build to the Actions cache; failures are only warnings. */
async function savePersistentBuild(
  binDirectory: string,
  key: string,
  dependencies: SourceInstallDependencies,
): Promise<void> {
  dependencies.info(`Saving build to the Actions cache with key \`${key}\`.`);
  try {
    // `saveCache` returns the new cache ID on success. For most failures, such
    // as another job saving the same key first, it logs the reason and returns
    // -1, so treat anything other than a positive ID as not saved.
    const cacheId = await dependencies.saveCache([binDirectory], key);
    if (cacheId > 0) {
      dependencies.info('Saved build to the Actions cache.');
    }
  } catch (error) {
    dependencies.warning(
      `Could not save Sprocket to the Actions cache: ${describe(error)}`,
    );
  }
}

/** Clones the revision into `root` and installs it with Cargo into `root/bin`. */
async function buildFromSource(
  revision: BranchRevision,
  platform: Platform,
  root: string,
  dependencies: SourceInstallDependencies,
): Promise<void> {
  const sourceDirectory = join(root, 'source');
  dependencies.info(
    `Cloning \`${REPOSITORY_URL}\` into \`${sourceDirectory}\`.`,
  );
  await withContext('Failed to clone the Sprocket repository', () =>
    dependencies.execute('git', [
      'clone',
      '--filter=blob:none',
      '--no-checkout',
      REPOSITORY_URL,
      sourceDirectory,
    ]),
  );
  dependencies.info(`Checking out commit \`${revision.commitSha}\`.`);
  await withContext(
    `Failed to check out Sprocket branch ${revision.name} at ${revision.commitSha}`,
    () =>
      dependencies.execute('git', [
        '-C',
        sourceDirectory,
        'checkout',
        '--detach',
        revision.commitSha,
      ]),
  );
  dependencies.info(
    `Building Sprocket from \`${sourceDirectory}\` with \`cargo install --locked\`.`,
  );
  await withContext(
    `Failed to install Sprocket branch ${revision.name} at ${revision.commitSha}`,
    () =>
      dependencies.execute('cargo', [
        'install',
        '--path',
        sourceDirectory,
        '--locked',
        '--root',
        root,
        'sprocket',
      ]),
  );
  await withContext(
    `Cargo did not install ${platform.executable} for Sprocket branch ${revision.name}`,
    () => dependencies.access(join(root, 'bin', platform.executable)),
  );
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function withContext<T>(
  message: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new Error(`${message}: ${describe(error)}`, { cause: error });
  }
}
