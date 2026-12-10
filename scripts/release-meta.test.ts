/**
 * The release workflow's rules: which tags may release, what the notes say,
 * which zips may ship, the CLI's contract with the workflow — plus the
 * repository invariant the release step leans on (every release-index row
 * has the same day, or the same "unreleased", in `CHANGELOG.md`).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RELEASES } from '../lib/release-notes/releases.ts';
import {
  argument,
  changelogEntry,
  compareVersions,
  errorAnnotation,
  isCalendarDate,
  isNewestVersion,
  main,
  parseReleaseTag,
  planOutputs,
  planRelease,
  releaseZips,
  repositoryName,
  unreadableZip,
  zipProblems,
  type CliIo,
  type PlanInput,
  type ReleaseZips,
  type ZipReader
} from './release-meta.ts';

const CHANGELOG = `# Changelog

Intro.

## 3.0.1 — 2026-12-12

### Fixed

- A fix.

## 3.0.0 — 2026-11-30

### Added

- Everything.
`;

const NAME = 'wpr-front-debugging-tool';

/** A plan input releasing 3.0.1, every rule met. */
const READY: PlanInput = {
  tag: 'v3.0.1',
  packageName: NAME,
  packageVersion: '3.0.1',
  changelog: CHANGELOG,
  releases: [
    { version: '3.0.1', announce: false, date: '2026-12-12' },
    { version: '3.0.0', announce: true, date: '2026-11-30' }
  ],
  tags: ['v3.0.0', 'v3.0.1'],
  repository: 'owner/repo'
};

const ZIPS: ReleaseZips = releaseZips(NAME, '3.0.1');

/** A release's zip names as a list (chrome, firefox, sources). */
function zipList(zips: ReleaseZips): string[] {
  return [zips.chrome, zips.firefox, zips.sources];
}

describe('parseReleaseTag', () => {
  it('reads vX.Y.Z', () => {
    expect(parseReleaseTag('v3.0.1')).toBe('3.0.1');
    expect(parseReleaseTag('v10.20.0')).toBe('10.20.0');
  });

  it('refuses anything a store version cannot be', () => {
    for (const tag of [
      '3.0.1',
      'v3.0',
      'v3.0.1.2',
      'v3.0.1-beta.1',
      'v03.0.1',
      'v3.0.1 ',
      'V3.0.1',
      'v3..1'
    ]) {
      expect(() => parseReleaseTag(tag), tag).toThrow(/not a release tag/);
    }
    expect(() => parseReleaseTag('v65536.0.0')).toThrow(/at most 65535/);
    expect(parseReleaseTag('v65535.0.0')).toBe('65535.0.0');
  });
});

describe('versions', () => {
  it('compares numerically, not as text', () => {
    expect(compareVersions('3.0.10', '3.0.9')).toBeGreaterThan(0);
    expect(compareVersions('3.0.0', '3.0.0')).toBe(0);
    expect(compareVersions('2.9.9', '3.0.0')).toBeLessThan(0);
  });

  it('marks latest only the highest release tag, ignoring other tags', () => {
    expect(isNewestVersion('3.0.1', ['v3.0.0', 'v3.0.1', 'v99-not-a-release'])).toBe(true);
    expect(isNewestVersion('3.0.2', ['v3.1.0', 'v3.0.2'])).toBe(false);
    expect(isNewestVersion('3.0.0', [])).toBe(true);
  });
});

describe('isCalendarDate', () => {
  it('accepts real days only', () => {
    expect(isCalendarDate('2026-12-12')).toBe(true);
    expect(isCalendarDate('2028-02-29')).toBe(true);
    for (const date of ['2026-02-30', '2026-13-01', '2026-00-10', '2026-1-01', 'unreleased']) {
      expect(isCalendarDate(date), date).toBe(false);
    }
  });
});

describe('changelogEntry', () => {
  it('reads a dated section up to the next one', () => {
    expect(changelogEntry(CHANGELOG, '3.0.1')).toEqual({
      date: '2026-12-12',
      body: '### Fixed\n\n- A fix.'
    });
    expect(changelogEntry(CHANGELOG, '3.0.0').body).toBe('### Added\n\n- Everything.');
  });

  it('reads CRLF files and trailing spaces after the heading', () => {
    const crlf = CHANGELOG.replace('## 3.0.1 — 2026-12-12', '## 3.0.1 — 2026-12-12  ').replace(
      /\n/g,
      '\r\n'
    );
    expect(changelogEntry(crlf, '3.0.1')).toEqual({
      date: '2026-12-12',
      body: '### Fixed\n\n- A fix.'
    });
  });

  it('reads "unreleased" as no date', () => {
    const changelog = CHANGELOG.replace('3.0.1 — 2026-12-12', '3.0.1 — unreleased');
    expect(changelogEntry(changelog, '3.0.1').date).toBeNull();
  });

  it('refuses a missing, duplicated, empty or impossibly dated section', () => {
    expect(() => changelogEntry(CHANGELOG, '3.0.2')).toThrow(/no "## 3.0.2/);
    expect(() =>
      changelogEntry(`${CHANGELOG}\n## 3.0.0 — 2026-11-30\n\n- again\n`, '3.0.0')
    ).toThrow(/2 sections/);
    expect(() =>
      changelogEntry('## 3.0.1 — 2026-12-12\n\n## 3.0.0 — 2026-11-30\n- x', '3.0.1')
    ).toThrow(/empty/);
    expect(() => changelogEntry('## 3.0.1 — 2026-02-30\n- x\n', '3.0.1')).toThrow(
      /not a calendar day/
    );
  });

  it('refuses anything but plain Markdown, whatever it is nested in', () => {
    const cases: readonly (readonly [string, RegExp])[] = [
      ['```\n## 3.0.0 — 2026-11-30\n```', /a code block/],
      ['- a\n\n  ```\n# Oops\n  ```', /a code block/],
      ['> ~~~', /a code block/],
      ['<pre>\n## 2.0.0 — 2026-01-01\n</pre>', /an HTML block/],
      ['<!--\n# todo\n-->', /an HTML block/],
      ['- <details>', /an HTML block/],
      ['[docs]: https://example.com', /link or footnote definition/],
      ['- [docs]: https://x.test', /link or footnote definition/],
      ['> 1. [^1]: note', /link or footnote definition/],
      ['[docs\npage]: https://x.test', /link or footnote definition/],
      ['[Beta]: prose is refused too (fails closed)', /link or footnote definition/],
      ['- fix\r## 2.0.0 — 2026-01-01', /a lone carriage return/]
    ];
    for (const [text, refusal] of cases) {
      const changelog = CHANGELOG.replace('- A fix.', `- A fix.\n\n${text}`);
      expect(() => changelogEntry(changelog, '3.0.1'), text).toThrow(refusal);
    }
    // Anywhere in the file, not only in the released section.
    expect(() => changelogEntry(`${CHANGELOG}\n[d]: https://e.com\n`, '3.0.1')).toThrow(
      /link or footnote definition/
    );
  });

  it('keeps inline formatting, inline code and task lists', () => {
    const text = '- [x] done, `## 3.0.0 — 2026-11-30` in code, **bold**, a [link](https://e.com).';
    const changelog = CHANGELOG.replace('- A fix.', text);
    expect(changelogEntry(changelog, '3.0.1').body).toBe(`### Fixed\n\n${text}`);
  });

  it('refuses a level-1/2 heading inside a section rather than cutting it short', () => {
    for (const heading of [' ## Older', '#\tOlder', '# Older', '  ## sub']) {
      const changelog = `## 3.0.1 — 2026-12-12\n- a\n${heading}\n- b\n`;
      expect(() => changelogEntry(changelog, '3.0.1'), heading).toThrow(/use ### and deeper/);
    }
    expect(changelogEntry('## 3.0.1 — 2026-12-12\n- a\n### Sub\n- b\n', '3.0.1').body).toBe(
      '- a\n### Sub\n- b'
    );
  });

  it("keeps a first line's indentation (indented code) and drops only blank edges", () => {
    const changelog =
      '## 3.0.1 — 2026-12-12\n\n    npm i x\n    run\n\n## 3.0.0 — 2026-11-30\n- x\n';
    expect(changelogEntry(changelog, '3.0.1').body).toBe('    npm i x\n    run');
  });

  it('never matches a version by prefix', () => {
    expect(() => changelogEntry('## 3.0.10 — 2026-12-12\n- x\n', '3.0.1')).toThrow(/no "## 3.0.1/);
  });
});

describe('releaseZips', () => {
  it("names the zips as WXT does for the package's name", () => {
    expect(ZIPS).toEqual({
      chrome: 'wpr-front-debugging-tool-3.0.1-chrome.zip',
      firefox: 'wpr-front-debugging-tool-3.0.1-firefox.zip',
      sources: 'wpr-front-debugging-tool-3.0.1-sources.zip'
    });
  });

  it('refuses a name WXT would rewrite', () => {
    for (const name of ['@scope/pkg', 'My Tool', 'tool_x', 'a--b', 'Tool']) {
      expect(() => releaseZips(name, '1.0.0'), name).toThrow(/WXT would rename/);
    }
  });
});

describe('planRelease', () => {
  it('plans a tag whose version, CHANGELOG and release row agree', () => {
    const plan = planRelease(READY);
    expect(plan).toMatchObject({ version: '3.0.1', date: '2026-12-12', latest: true, zips: ZIPS });
    expect(plan.notes.startsWith('### Fixed\n\n- A fix.\n\n### Files')).toBe(true);
    for (const zip of zipList(ZIPS)) expect(plan.notes).toContain(zip);
    expect(plan.notes).toContain('gh attestation verify <zip> --repo owner/repo');
  });

  it('refuses a tag that is not package.json version', () => {
    expect(() => planRelease({ ...READY, tag: 'v3.0.2' })).toThrow(
      /does not match package.json version 3.0.1/
    );
  });

  it('refuses an undated CHANGELOG section (the release checklist is unfinished)', () => {
    const changelog = CHANGELOG.replace('3.0.1 — 2026-12-12', '3.0.1 — unreleased');
    expect(() => planRelease({ ...READY, changelog })).toThrow(/still "unreleased"/);
  });

  it('refuses a missing or differently dated release row', () => {
    expect(() => planRelease({ ...READY, releases: [] })).toThrow(/no 3.0.1 row/);
    expect(() =>
      planRelease({ ...READY, releases: [{ version: '3.0.1', announce: false }] })
    ).toThrow(/dated 2026-12-12 in CHANGELOG.md but not at all/);
    expect(() =>
      planRelease({
        ...READY,
        releases: [{ version: '3.0.1', announce: false, date: '2026-12-11' }]
      })
    ).toThrow(/but 2026-12-11/);
  });

  it('does not take "Latest" from a newer line', () => {
    expect(planRelease({ ...READY, tags: ['v3.1.0'] }).latest).toBe(false);
  });

  it('prints one key=value line per workflow output', () => {
    expect(planOutputs(planRelease(READY))).toBe(
      [
        'version=3.0.1',
        'date=2026-12-12',
        'latest=true',
        `chrome-zip=${ZIPS.chrome}`,
        `firefox-zip=${ZIPS.firefox}`,
        `sources-zip=${ZIPS.sources}`,
        ''
      ].join('\n')
    );
  });
});

/**
 * A reader over in-memory zips (name → entry → text) that fails like `unzip`
 * on a zip it does not hold.
 */
function memoryZips(zips: Record<string, Record<string, string>>): ZipReader {
  const zip = (name: string): Record<string, string> => {
    const entries = zips[name];
    if (entries === undefined) throw new Error(`cannot find ${name}`);
    return entries;
  };
  return {
    list: (name) => Object.keys(zip(name)),
    read: (name, entry) => {
      const text = zip(name)[entry];
      if (text === undefined) throw new Error(`no ${entry} in ${name}`);
      return text;
    }
  };
}

/** The three good zips of a version. */
function goodZips(version: string): Record<string, Record<string, string>> {
  const names = releaseZips(NAME, version);
  return {
    [names.chrome]: {
      'manifest.json': JSON.stringify({ version, manifest_version: 3 }),
      'background.js': ''
    },
    [names.firefox]: { 'manifest.json': JSON.stringify({ version, manifest_version: 2 }) },
    [names.sources]: { 'package.json': JSON.stringify({ version }), 'wxt.config.ts': '' }
  };
}

describe('zipProblems', () => {
  it('passes the three good zips', () => {
    const zips = goodZips('3.0.1');
    expect(zipProblems(ZIPS, '3.0.1', Object.keys(zips), memoryZips(zips))).toEqual([]);
  });

  it('refuses stray zips (e.g. an older version left in the folder)', () => {
    const zips = { ...goodZips('3.0.1'), ...goodZips('3.0.0') };
    expect(zipProblems(ZIPS, '3.0.1', Object.keys(zips), memoryZips(zips))).toEqual(
      zipList(releaseZips(NAME, '3.0.0')).map(
        (name) => `Unexpected zip ${name} (only this version's three zips may ship).`
      )
    );
  });

  it('lists missing zips without reading any (an absent zip cannot be opened)', () => {
    const present = { [ZIPS.chrome]: goodZips('3.0.1')[ZIPS.chrome] ?? {} };
    expect(zipProblems(ZIPS, '3.0.1', Object.keys(present), memoryZips(present))).toEqual([
      `Missing ${ZIPS.firefox}.`,
      `Missing ${ZIPS.sources}.`
    ]);
  });

  it('refuses a wrong version, manifest version, source maps or missing files', () => {
    const zips = goodZips('3.0.1');
    zips[ZIPS.chrome] = {
      'manifest.json': JSON.stringify({ version: '3.0.0', manifest_version: 2 }),
      'a.js.map': ''
    };
    zips[ZIPS.firefox] = { 'readme.txt': '' };
    zips[ZIPS.sources] = { 'package.json': JSON.stringify({ version: '3.0.0' }) };
    expect(zipProblems(ZIPS, '3.0.1', Object.keys(zips), memoryZips(zips))).toEqual([
      `${ZIPS.chrome}: manifest version "3.0.0", expected "3.0.1".`,
      `${ZIPS.chrome}: manifest_version 2, expected 3.`,
      `${ZIPS.chrome}: carries source maps (a.js.map).`,
      `${ZIPS.firefox}: no manifest.json at its root.`,
      `${ZIPS.sources}: package.json version "3.0.0", expected "3.0.1".`
    ]);
    zips[ZIPS.sources] = {};
    expect(zipProblems(ZIPS, '3.0.1', Object.keys(zips), memoryZips(zips))).toContain(
      `${ZIPS.sources}: no package.json at its root.`
    );
  });

  it('names the zip and entry of unreadable JSON, and keeps checking the others', () => {
    const zips = goodZips('3.0.1');
    zips[ZIPS.chrome] = { 'manifest.json': '{ broken' };
    zips[ZIPS.sources] = { 'package.json': '[]' };
    const problems = zipProblems(ZIPS, '3.0.1', Object.keys(zips), memoryZips(zips));
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(
      /^wpr-front-debugging-tool-3\.0\.1-chrome\.zip: manifest\.json is not readable JSON \(/
    );
    expect(problems[1]).toBe(`${ZIPS.sources}: package.json is not a JSON object.`);
  });
});

describe('errors', () => {
  it('escapes an annotation so a multi-line cause stays one line', () => {
    expect(errorAnnotation('a\nb\r\nc 100%')).toBe('::error::a%0Ab%0D%0Ac 100%25\n');
  });

  it("names an unreadable zip with unzip's first stderr line, else the error", () => {
    const failure = Object.assign(new Error('Command failed: unzip -Z1 x.zip'), {
      stderr:
        '[/tmp/x.zip]\n  End-of-central-directory signature not found.  Either this file is not\n  a zipfile.\nzipinfo:  cannot find zipfile directory in /tmp/x.zip\n'
    });
    expect(unreadableZip('x.zip', failure)).toBe(
      'x.zip: not a readable zip (End-of-central-directory signature not found. Either this file is not a zipfile.).'
    );
    expect(unreadableZip('x.zip', new Error('spawn unzip ENOENT'))).toBe(
      'x.zip: not a readable zip (spawn unzip ENOENT).'
    );
    const spawn = Object.assign(new Error('spawnSync unzip ENOENT'), { stderr: undefined });
    expect(unreadableZip('x.zip', spawn)).toBe(
      'x.zip: not a readable zip (spawnSync unzip ENOENT).'
    );
    const buffer = Object.assign(new Error('x'), { stderr: Buffer.from('[p]\n  bad zip\n') });
    expect(unreadableZip('x.zip', buffer)).toBe('x.zip: not a readable zip (bad zip).');
    const long = Object.assign(new Error('x'), { stderr: `  ${'a'.repeat(300)}\n` });
    expect(unreadableZip('x.zip', long)).toBe(`x.zip: not a readable zip (${'a'.repeat(200)}).`);
  });
});

describe('argument and repositoryName', () => {
  it('reads --name value, refusing a missing value or another option', () => {
    expect(argument(['plan', '--tag', 'v1.0.0'], 'tag')).toBe('v1.0.0');
    expect(() => argument(['plan'], 'tag')).toThrow('Missing --tag <value>.');
    expect(() => argument(['plan', '--tag'], 'tag')).toThrow('Missing --tag');
    expect(() => argument(['plan', '--tag', '--notes-out', 'x'], 'tag')).toThrow('Missing --tag');
  });

  it("prefers Actions' repository, else package.json's GitHub URL", () => {
    expect(repositoryName({ GITHUB_REPOSITORY: 'a/b' }, 'git+https://github.com/c/d.git')).toBe(
      'a/b'
    );
    expect(repositoryName({}, 'git+https://github.com/wp-media/wpr-front-debugging-tool.git')).toBe(
      'wp-media/wpr-front-debugging-tool'
    );
    expect(repositoryName({ GITHUB_REPOSITORY: '' }, 'git@github.com:c/d.git')).toBe('c/d');
    expect(() => repositoryName({}, undefined)).toThrow(/No repository/);
    expect(() => repositoryName({}, 'https://gitlab.com/c/d')).toThrow(/No repository/);
  });
});

/** A fake CLI world: repository files, tags, an output folder's zips. */
function cli(files: Record<string, string>, zips: Record<string, Record<string, string>> = {}) {
  const written: Record<string, string> = {};
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    readText: (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    },
    writeText: (path, text) => {
      written[path] = text;
    },
    listTags: () => ['v3.0.0', ''],
    listZips: () => Object.keys(zips),
    zipReader: () => memoryZips(zips),
    env: { GITHUB_REPOSITORY: 'owner/repo' },
    out: (text) => out.push(text),
    err: (text) => err.push(text)
  };
  return { io, written, out, err };
}

/** The repository files of a checkout ready to release `version`. */
function checkout(version: string, changelog = CHANGELOG): Record<string, string> {
  return {
    'package.json': JSON.stringify({ name: NAME, version }),
    'CHANGELOG.md': changelog
  };
}

describe('main', () => {
  it('plan: writes the notes, prints the outputs, exits 0 (the release index is the real one)', () => {
    const real = RELEASES.find((release) => 'date' in release);
    if (real === undefined || !('date' in real)) throw new Error('no dated release to plan');
    const changelog = `## ${real.version} — ${real.date}\n\n- shipped\n`;
    const world = cli(checkout(real.version, changelog));
    expect(main(['plan', '--tag', `v${real.version}`, '--notes-out', 'notes.md'], world.io)).toBe(
      0
    );
    expect(world.err).toEqual([]);
    expect(world.out.join('')).toContain(`version=${real.version}\ndate=${real.date}\n`);
    expect(world.written['notes.md']).toContain('- shipped');
    expect(world.written['notes.md']).toContain('--repo owner/repo');
  });

  it('plan: a refused tag exits 1 with one GitHub error annotation', () => {
    const world = cli(checkout('3.0.1'));
    expect(main(['plan', '--tag', 'v3.0.2', '--notes-out', 'n'], world.io)).toBe(1);
    expect(world.err).toEqual([
      '::error::Tag v3.0.2 does not match package.json version 3.0.1: bump the version (or tag v3.0.1).\n'
    ]);
    expect(world.out).toEqual([]);
    expect(world.written).toEqual({});
  });

  it('verify-zips: exits 0 on good zips, 1 with one annotation per problem', () => {
    const good = cli(checkout('3.0.1'), goodZips('3.0.1'));
    expect(main(['verify-zips', '--version', '3.0.1', '--dir', '.output'], good.io)).toBe(0);
    expect(good.out.join('')).toMatch(/^Release zips verified: /);

    const all = goodZips('3.0.1');
    const zips = Object.fromEntries(Object.entries(all).filter(([name]) => name !== ZIPS.sources));
    const bad = cli(checkout('3.0.1'), zips);
    expect(main(['verify-zips', '--version', '3.0.1', '--dir', '.output'], bad.io)).toBe(1);
    expect(bad.err).toEqual([`::error::Missing ${ZIPS.sources}.\n`]);
  });

  it('refuses an unknown command or a missing argument, exit 1', () => {
    const world = cli(checkout('3.0.1'));
    expect(main(['publish'], world.io)).toBe(1);
    expect(main(['verify-zips', '--dir', '.output'], world.io)).toBe(1);
    expect(world.err).toEqual([
      '::error::Unknown command "publish": use plan or verify-zips.\n',
      '::error::Missing --version <value>.\n'
    ]);
  });
});

describe('the repository', () => {
  it('dates every release row as its CHANGELOG section does (a real day, or both undated)', () => {
    const changelog = readFileSync(join(import.meta.dirname, '..', 'CHANGELOG.md'), 'utf8');
    for (const release of RELEASES) {
      const entry = changelogEntry(changelog, release.version);
      const date = 'date' in release ? release.date : null;
      expect(entry.date, release.version).toBe(date);
      if (date !== null) expect(isCalendarDate(date), release.version).toBe(true);
    }
  });

  it('names its package so WXT keeps the name in its zips', () => {
    const pkg = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')
    ) as {
      name: string;
    };
    expect(() => releaseZips(pkg.name, '1.0.0')).not.toThrow();
  });
});
