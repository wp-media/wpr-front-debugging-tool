/**
 * The release workflow's checks and metadata (`.github/workflows/release.yml`):
 * what a `vX.Y.Z` tag may release, the notes it carries, and whether the
 * store zips built for it are the right ones. Pure functions over injected
 * reads, so every rule is unit-tested; the CLI below is the workflow's only
 * entry point, and a local rehearsal runs the same commands.
 *
 * Runs under Node's native TypeScript (type-stripping — erasable syntax only).
 *
 * CLI:
 * - `plan --tag <vX.Y.Z> --notes-out <file>`: refuses a tag the checkout cannot
 *   release (tag ≠ `package.json` version, no dated CHANGELOG section, no
 *   `releases.ts` row with the same day), writes the release notes, and
 *   prints `key=value` lines for `$GITHUB_OUTPUT`: `version`, `date`,
 *   `latest`, `chrome-zip`, `firefox-zip`, `sources-zip`.
 * - `verify-zips --version <X.Y.Z> --dir <folder>`: refuses unless the
 *   folder holds exactly the three expected zips, each manifest names that
 *   version and its browser's manifest version, the store zips carry no
 *   source maps, and the sources zip's `package.json` names that version.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RELEASES, type ReleaseEntry } from '../lib/release-notes/releases.ts';

/** A release tag: `v` + three numbers without leading zeros (no pre-release). */
const TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Chromium's ceiling for each dot-separated manifest version number. */
const MANIFEST_PART_MAX = 65_535;

/** A CHANGELOG release heading: `## <version> — <YYYY-MM-DD | unreleased>`. */
const HEADING_PATTERN = /^## (\S+) — (\d{4}-\d{2}-\d{2}|unreleased)\s*$/;

/**
 * A level-1 or level-2 ATX heading (CommonMark, up to 3 spaces in): where a
 * release section ends — and it must be the next release's heading, since
 * a section holds only `###` and deeper.
 */
const SECTION_END_PATTERN = /^ {0,3}#{1,2}(?:[ \t]|$)/;

/**
 * What `CHANGELOG.md` may not contain, so a section's notes render in
 * isolation exactly as in the file (plain Markdown only: headings,
 * paragraphs, lists, inline formatting). Code blocks and HTML blocks can
 * hide or fake headings, `]:` (any link or footnote definition) defines
 * references across the whole file, and a lone carriage return is a line
 * break GitHub sees but a line split would not — each could make the notes
 * lose text or take another release's. Refused, never parsed.
 */
const CHANGELOG_REFUSALS: readonly { readonly pattern: RegExp; readonly what: string }[] = [
  {
    pattern: /^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(?:```|~~~)/m,
    what: 'a code block'
  },
  {
    pattern: /^[ \t]*(?:>[ \t]*)*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*<[A-Za-z!?/]/m,
    what: 'an HTML block'
  },
  { pattern: /\]:/, what: 'a link or footnote definition ("]:")' },
  { pattern: /\r(?!\n)/, what: 'a lone carriage return' }
];

/**
 * A package name WXT keeps as is in its zip names (its file-safe form is
 * lowercase alphanumeric words joined by single hyphens).
 */
const ZIP_SAFE_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A GitHub repository URL's `owner/name` part. */
const GITHUB_REPOSITORY_PATTERN = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?$/;

/** One release section of `CHANGELOG.md`. */
export interface ChangelogEntry {
  /** Release day; null while the heading says "unreleased". */
  readonly date: string | null;
  /** The section's text under its heading, trimmed. */
  readonly body: string;
}

/** The three zips of a release, by role. */
export interface ReleaseZips {
  /** Chromium build: the Chrome Web Store upload. */
  readonly chrome: string;
  /** Firefox build: the AMO upload. */
  readonly firefox: string;
  /** Firefox sources: what AMO reviewers rebuild from. */
  readonly sources: string;
}

/** What a tag releases, once every check passed. */
export interface ReleasePlan {
  /** The version (`3.0.1`). */
  readonly version: string;
  /** The release day (`YYYY-MM-DD`), as CHANGELOG and the release index agree. */
  readonly date: string;
  /** Whether the release becomes "Latest" (the highest version tagged). */
  readonly latest: boolean;
  /** The zip file names the release ships. */
  readonly zips: ReleaseZips;
  /** The GitHub release body (Markdown). */
  readonly notes: string;
}

/** The checkout facts {@link planRelease} decides from. */
export interface PlanInput {
  /** The tag being released (or rehearsed). */
  readonly tag: string;
  /** `package.json` `name`: the zips' name prefix. */
  readonly packageName: string;
  /** `package.json` `version`. */
  readonly packageVersion: string;
  /** `CHANGELOG.md`'s text. */
  readonly changelog: string;
  /** The release index (`lib/release-notes/releases.ts`). */
  readonly releases: readonly ReleaseEntry[];
  /** Every tag in the repository (any name; non-release tags are ignored). */
  readonly tags: readonly string[];
  /** `owner/name`, for the verification command in the notes. */
  readonly repository: string;
}

/**
 * The version a release tag names.
 *
 * @param tag The tag name (`v3.0.1`).
 * @returns The version (`3.0.1`).
 * @throws {@link Error} naming the tag when it is not `vX.Y.Z` or a number
 *   exceeds what a browser manifest accepts.
 */
export function parseReleaseTag(tag: string): string {
  const match = TAG_PATTERN.exec(tag);
  if (match === null) {
    throw new Error(
      `Tag "${tag}" is not a release tag: expected v<major>.<minor>.<patch>, e.g. v3.0.1.`
    );
  }
  if (match.slice(1).some((part) => Number(part) > MANIFEST_PART_MAX)) {
    throw new Error(
      `Tag "${tag}": each version number must be at most ${String(MANIFEST_PART_MAX)}.`
    );
  }
  return tag.slice(1);
}

/**
 * Compare two `X.Y.Z` versions numerically.
 *
 * @param a One version.
 * @param b The other.
 * @returns Negative, zero or positive, as `a` sorts before, with or after `b`.
 */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * Whether a version is at least every release tag's, so it becomes "Latest"
 * (a patch tagged for an older line never takes that badge from a newer one).
 *
 * @param version The version being released.
 * @param tags Every tag name; only release tags count.
 * @returns True when no release tag names a higher version.
 */
export function isNewestVersion(version: string, tags: readonly string[]): boolean {
  return tags
    .filter((tag) => TAG_PATTERN.test(tag))
    .every((tag) => compareVersions(version, tag.slice(1)) >= 0);
}

/**
 * Whether a `YYYY-MM-DD` string names a real calendar day.
 *
 * @param date The date text.
 * @returns False for shapes like `2026-02-30` or `2026-13-01`.
 */
export function isCalendarDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

/**
 * Read one version's section of `CHANGELOG.md`: from its heading to the next
 * release's heading or the file's end.
 *
 * @param changelog The file's text.
 * @param version The version.
 * @returns Its date (null if "unreleased") and body.
 * @throws {@link Error} when the file holds anything but plain Markdown
 *   ({@link CHANGELOG_REFUSALS}), no section (or more than one) has that
 *   version, its date is no calendar day, it is empty, or a level-1/2
 *   heading that is not the next release's would end it (only `###` and
 *   deeper belong in a section — never cut short silently).
 */
export function changelogEntry(changelog: string, version: string): ChangelogEntry {
  for (const refusal of CHANGELOG_REFUSALS) {
    if (refusal.pattern.test(changelog)) {
      throw new Error(
        `CHANGELOG.md contains ${refusal.what}: keep it plain Markdown (headings, paragraphs, lists, inline formatting), so each release section renders alone as in the file.`
      );
    }
  }
  const lines = changelog.split(/\r?\n/);
  const starts = lines.flatMap((line, index) => {
    const heading = HEADING_PATTERN.exec(line);
    return heading?.[1] === version ? [{ index, date: heading[2] ?? '' }] : [];
  });
  const start = starts[0];
  if (start === undefined) {
    throw new Error(`CHANGELOG.md has no "## ${version} — <date>" section.`);
  }
  if (starts.length > 1) {
    throw new Error(`CHANGELOG.md has ${String(starts.length)} sections for ${version}.`);
  }
  if (start.date !== 'unreleased' && !isCalendarDate(start.date)) {
    throw new Error(`CHANGELOG.md's ${version} date "${start.date}" is not a calendar day.`);
  }
  const offset = lines.slice(start.index + 1).findIndex((line) => SECTION_END_PATTERN.test(line));
  const end = offset === -1 ? lines.length : start.index + 1 + offset;
  const endLine = lines[end];
  if (endLine !== undefined && !HEADING_PATTERN.test(endLine)) {
    throw new Error(
      `CHANGELOG.md's ${version} section has the heading "${endLine.trim()}": inside a release section use ### and deeper (a level-1/2 heading ends the section).`
    );
  }
  // Leading blank lines and trailing whitespace only: a first line's indent is content.
  const body = lines
    .slice(start.index + 1, end)
    .join('\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd();
  if (body.trim() === '') throw new Error(`CHANGELOG.md's ${version} section is empty.`);
  return { date: start.date === 'unreleased' ? null : start.date, body };
}

/**
 * The zips a release ships, named as WXT names them by default
 * (`{{name}}-{{version}}-{{browser}}.zip`, `{{name}}-{{version}}-sources.zip`).
 *
 * @param packageName `package.json` `name`.
 * @param version The version.
 * @returns The three file names.
 * @throws {@link Error} when WXT would rewrite the name (the names would not match).
 */
export function releaseZips(packageName: string, version: string): ReleaseZips {
  if (!ZIP_SAFE_NAME.test(packageName)) {
    throw new Error(
      `package.json name "${packageName}" is not lowercase words joined by hyphens: WXT would rename its zips.`
    );
  }
  const prefix = `${packageName}-${version}`;
  return {
    chrome: `${prefix}-chrome.zip`,
    firefox: `${prefix}-firefox.zip`,
    sources: `${prefix}-sources.zip`
  };
}

/**
 * The GitHub release body: the version's CHANGELOG section, then what each
 * file is for and how to verify it.
 *
 * @param body The version's CHANGELOG section.
 * @param zips Its zip names.
 * @param repository `owner/name`.
 * @returns The Markdown body.
 */
export function releaseNotes(body: string, zips: ReleaseZips, repository: string): string {
  return [
    body,
    '',
    '### Files',
    '',
    `- \`${zips.chrome}\`: Chrome Web Store upload.`,
    `- \`${zips.firefox}\`: Firefox Add-ons (AMO) upload.`,
    `- \`${zips.sources}\`: AMO source code upload; rebuild steps in the README, "Building from source".`,
    '- `SHA256SUMS.txt`: SHA-256 of each zip.',
    '',
    `Each zip carries a build provenance attestation: \`gh attestation verify <zip> --repo ${repository}\`.`,
    ''
  ].join('\n');
}

/**
 * Decide what a tag releases, refusing anything the release checklist has
 * not finished: the version, its dated CHANGELOG section and its dated
 * release-index row must all agree.
 *
 * @param input The checkout facts.
 * @returns The plan.
 * @throws {@link Error} naming the first unmet rule and its remedy.
 */
export function planRelease(input: PlanInput): ReleasePlan {
  const version = parseReleaseTag(input.tag);
  if (version !== input.packageVersion) {
    throw new Error(
      `Tag ${input.tag} does not match package.json version ${input.packageVersion}: bump the version (or tag v${input.packageVersion}).`
    );
  }
  const zips = releaseZips(input.packageName, version);
  const entry = changelogEntry(input.changelog, version);
  if (entry.date === null) {
    throw new Error(
      `CHANGELOG.md's ${version} section is still "unreleased": date it (and its lib/release-notes/releases.ts row) on release day.`
    );
  }
  const row = input.releases.find((release) => release.version === version);
  if (row === undefined) throw new Error(`lib/release-notes/releases.ts has no ${version} row.`);
  if (row.date !== entry.date) {
    throw new Error(
      `${version} is dated ${entry.date} in CHANGELOG.md but ${row.date ?? 'not at all'} in lib/release-notes/releases.ts: set the same day in both.`
    );
  }
  return {
    version,
    date: entry.date,
    latest: isNewestVersion(version, input.tags),
    zips,
    notes: releaseNotes(entry.body, zips, input.repository)
  };
}

/**
 * The `key=value` lines `plan` prints for `$GITHUB_OUTPUT` (every value is
 * pattern-checked above, so none can carry a newline).
 *
 * @param plan The plan.
 * @returns The lines, newline-terminated.
 */
export function planOutputs(plan: ReleasePlan): string {
  return [
    `version=${plan.version}`,
    `date=${plan.date}`,
    `latest=${String(plan.latest)}`,
    `chrome-zip=${plan.zips.chrome}`,
    `firefox-zip=${plan.zips.firefox}`,
    `sources-zip=${plan.zips.sources}`,
    ''
  ].join('\n');
}

/** Reads inside a zip (injected: the CLI uses `unzip`). */
export interface ZipReader {
  /** Every entry path. */
  list(zip: string): readonly string[];
  /** One entry's text. */
  read(zip: string, entry: string): string;
}

/**
 * Parse a JSON entry of a zip into its top-level fields.
 *
 * @param zip The zip.
 * @param entry The entry.
 * @param reader Reads inside the zip.
 * @returns The fields, or a problem naming the zip and entry.
 */
function zipJson(
  zip: string,
  entry: string,
  reader: ZipReader
): Record<string, unknown> | { readonly problem: string } {
  try {
    const value: unknown = JSON.parse(reader.read(zip, entry));
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return { problem: `${zip}: ${entry} is not a JSON object.` };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { problem: `${zip}: ${entry} is not readable JSON (${reason}).` };
  }
}

/**
 * Check one store zip's manifest and contents.
 *
 * @param zip The zip.
 * @param version The version its manifest must name.
 * @param manifestVersion Its browser's manifest version (Chromium 3, Firefox 2).
 * @param reader Reads inside the zip.
 * @returns The problems found (empty: fine).
 */
function storeZipProblems(
  zip: string,
  version: string,
  manifestVersion: number,
  reader: ZipReader
): string[] {
  const entries = reader.list(zip);
  if (!entries.includes('manifest.json')) return [`${zip}: no manifest.json at its root.`];
  const manifest = zipJson(zip, 'manifest.json', reader);
  if ('problem' in manifest) return [String(manifest.problem)];
  const problems: string[] = [];
  if (manifest.version !== version) {
    problems.push(
      `${zip}: manifest version ${JSON.stringify(manifest.version)}, expected "${version}".`
    );
  }
  if (manifest.manifest_version !== manifestVersion) {
    problems.push(
      `${zip}: manifest_version ${JSON.stringify(manifest.manifest_version)}, expected ${String(manifestVersion)}.`
    );
  }
  const maps = entries.filter((entry) => entry.endsWith('.map'));
  if (maps.length > 0) {
    problems.push(`${zip}: carries source maps (${maps.slice(0, 3).join(', ')}).`);
  }
  return problems;
}

/**
 * Check the sources zip: its `package.json` names the version.
 *
 * @param zip The sources zip.
 * @param version The version.
 * @param reader Reads inside the zip.
 * @returns The problems found (empty: fine).
 */
function sourcesZipProblems(zip: string, version: string, reader: ZipReader): string[] {
  if (!reader.list(zip).includes('package.json')) return [`${zip}: no package.json at its root.`];
  const pkg = zipJson(zip, 'package.json', reader);
  if ('problem' in pkg) return [String(pkg.problem)];
  return pkg.version === version
    ? []
    : [`${zip}: package.json version ${JSON.stringify(pkg.version)}, expected "${version}".`];
}

/**
 * Check a folder's release zips: exactly the three expected ones, each
 * naming the version (manifests, sources `package.json`), Chromium MV3 and
 * Firefox MV2, no source maps in the store zips.
 *
 * @param zips The expected names.
 * @param version The version.
 * @param present The folder's `.zip` file names.
 * @param reader Reads inside a zip, by file name (only ever a present one).
 * @returns The problems found (empty: the release may ship them).
 */
export function zipProblems(
  zips: ReleaseZips,
  version: string,
  present: readonly string[],
  reader: ZipReader
): string[] {
  const expected = [zips.chrome, zips.firefox, zips.sources];
  const missing = expected.filter((name) => !present.includes(name));
  const extra = present.filter((name) => !expected.includes(name));
  const problems = [
    ...missing.map((name) => `Missing ${name}.`),
    ...extra.map((name) => `Unexpected zip ${name} (only this version's three zips may ship).`)
  ];
  if (missing.length > 0) return problems;
  return [
    ...problems,
    ...storeZipProblems(zips.chrome, version, 3, reader),
    ...storeZipProblems(zips.firefox, version, 2, reader),
    ...sourcesZipProblems(zips.sources, version, reader)
  ];
}

/**
 * One `--name value` argument.
 *
 * @param args The CLI arguments.
 * @param name The option name, without dashes.
 * @returns Its value.
 * @throws {@link Error} when it is missing or followed by another option.
 */
export function argument(args: readonly string[], name: string): string {
  const index = args.indexOf(`--${name}`);
  const value = index === -1 ? undefined : args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`Missing --${name} <value>.`);
  return value;
}

/**
 * `owner/name` for the notes: the Actions-provided repository, else the one
 * `package.json` names (a local run).
 *
 * @param env The process environment.
 * @param repositoryUrl `package.json` `repository.url`, if any.
 * @returns The repository.
 * @throws {@link Error} when neither names a GitHub repository.
 */
export function repositoryName(
  env: Readonly<Record<string, string | undefined>>,
  repositoryUrl: unknown
): string {
  const fromEnv = env.GITHUB_REPOSITORY;
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const match =
    typeof repositoryUrl === 'string' ? GITHUB_REPOSITORY_PATTERN.exec(repositoryUrl) : null;
  if (match?.[1] === undefined) {
    throw new Error('No repository: set GITHUB_REPOSITORY or package.json repository.url.');
  }
  return match[1];
}

/**
 * A GitHub error annotation (`::error::`) for a message, escaped as workflow
 * commands require, so a multi-line cause stays one annotation.
 *
 * @param message The message.
 * @returns The annotation line, newline-terminated.
 */
export function errorAnnotation(message: string): string {
  const escaped = message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  return `::error::${escaped}\n`;
}

/** The longest cause {@link unreadableZip} quotes. */
const ZIP_CAUSE_MAX = 200;

/**
 * One line naming why a zip could not be read: `unzip` prints a "[<path>]"
 * line, then its cause wrapped over indented lines — those are joined.
 *
 * @param zip The zip.
 * @param error What the reader threw (`execFileSync`'s error carries `stderr`).
 * @returns The problem text.
 */
export function unreadableZip(zip: string, error: unknown): string {
  const raw = typeof error === 'object' && error !== null && 'stderr' in error ? error.stderr : '';
  // A spawn failure (no `unzip` installed) carries `stderr: undefined`.
  const stderr = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : '';
  const lines = stderr.split(/\r?\n/);
  const first = lines.findIndex((line) => line.trim() !== '' && !line.startsWith('['));
  const wrapped: string[] = [];
  for (let index = first; first !== -1 && index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.trim() === '' || (index > first && !/^\s/.test(line))) break;
    wrapped.push(line.trim());
  }
  const joined = wrapped.join(' ').replace(/\s+/g, ' ');
  const fallback = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
  const cause = (joined || fallback.trim() || 'unknown error').slice(0, ZIP_CAUSE_MAX);
  return `${zip}: not a readable zip (${cause}).`;
}

/** The CLI's side effects (injected, so the commands are unit-tested). */
export interface CliIo {
  /** Reads a repository file's text. */
  readText(path: string): string;
  /** Writes a file (the notes). */
  writeText(path: string, text: string): void;
  /** Every tag of the checkout. */
  listTags(): readonly string[];
  /** A folder's `.zip` file names. */
  listZips(dir: string): readonly string[];
  /** Reads inside a folder's zips. */
  zipReader(dir: string): ZipReader;
  /** The process environment. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Standard output. */
  out(text: string): void;
  /** Standard error. */
  err(text: string): void;
}

/**
 * `package.json`'s fields the commands read.
 *
 * @param io The CLI's side effects.
 * @returns Its name, version and repository URL (unvalidated).
 */
function readPackage(io: CliIo): { name: unknown; version: unknown; repositoryUrl: unknown } {
  const pkg = JSON.parse(io.readText('package.json')) as {
    name?: unknown;
    version?: unknown;
    repository?: { url?: unknown };
  };
  return { name: pkg.name, version: pkg.version, repositoryUrl: pkg.repository?.url };
}

/**
 * The CLI (see the module comment).
 *
 * @param args The arguments after the script path.
 * @param io Its side effects.
 * @returns The process exit code: 0 done, 1 refused (reasons on stderr as
 *   GitHub `::error::` annotations).
 */
export function main(args: readonly string[], io: CliIo): number {
  try {
    const pkg = readPackage(io);
    if (args[0] === 'plan') {
      const plan = planRelease({
        tag: argument(args, 'tag'),
        packageName: String(pkg.name),
        packageVersion: String(pkg.version),
        changelog: io.readText('CHANGELOG.md'),
        releases: RELEASES,
        tags: io.listTags(),
        repository: repositoryName(io.env, pkg.repositoryUrl)
      });
      io.writeText(argument(args, 'notes-out'), plan.notes);
      io.out(planOutputs(plan));
      return 0;
    }
    if (args[0] === 'verify-zips') {
      const version = argument(args, 'version');
      const dir = argument(args, 'dir');
      const present = io.listZips(dir);
      const problems = zipProblems(
        releaseZips(String(pkg.name), version),
        version,
        present,
        io.zipReader(dir)
      );
      for (const problem of problems) io.err(errorAnnotation(problem));
      if (problems.length === 0) io.out(`Release zips verified: ${present.join(', ')}\n`);
      return problems.length === 0 ? 0 : 1;
    }
    throw new Error(`Unknown command "${args[0] ?? ''}": use plan or verify-zips.`);
  } catch (error) {
    io.err(errorAnnotation(error instanceof Error ? error.message : String(error)));
    return 1;
  }
}

/**
 * The real side effects, rooted at the repository.
 *
 * @param root The repository root.
 * @returns The CLI's I/O.
 */
function processIo(root: string): CliIo {
  /**
   * Runs `unzip` on one zip.
   *
   * @param zip The zip's file name (for the failure text).
   * @param args `unzip`'s arguments.
   * @returns Its stdout.
   * @throws {@link Error} one line naming the zip, when it cannot be read.
   */
  const unzip = (zip: string, args: readonly string[]): string => {
    try {
      return execFileSync('unzip', [...args], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      throw new Error(unreadableZip(zip, error));
    }
  };
  return {
    readText: (path) => readFileSync(join(root, path), 'utf8'),
    writeText: (path, text) => {
      writeFileSync(path, text);
    },
    listTags: () =>
      execFileSync('git', ['tag', '--list'], { cwd: root, encoding: 'utf8' }).split('\n'),
    listZips: (dir) => readdirSync(resolve(dir)).filter((name) => name.endsWith('.zip')),
    zipReader: (dir) => ({
      list: (zip) =>
        unzip(zip, ['-Z1', join(resolve(dir), zip)])
          .split('\n')
          .filter((line) => line !== ''),
      // Only ever called with an entry `list` just returned (no wildcard characters).
      read: (zip, entry) => unzip(zip, ['-p', join(resolve(dir), zip), entry])
    }),
    env: process.env,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text)
  };
}

if (
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.exitCode = main(process.argv.slice(2), processIo(resolve(import.meta.dirname, '..')));
}
