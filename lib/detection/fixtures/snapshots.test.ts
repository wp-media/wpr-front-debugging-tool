/**
 * Fixture corpus runner: the port engine must equal the test-only reference
 * implementation on every fixture, both outputs must still equal the last
 * reviewed expectation snapshot, and each port pass must parse the page
 * exactly once. Speed is not timed here: the full pass is dominated by
 * happy-dom's parse and GC, so its time says little about the engine and
 * flakes on loaded runners. The parse count pins that pass's main cost
 * deterministically, and the local `pnpm bench:detection` gate times both
 * engines' checks on this same corpus. Snapshots
 * are committed next to the fixtures; regenerate them with
 * `WRITE_SNAPSHOTS=1 pnpm test -- lib/detection/fixtures/snapshots.test.ts`
 * after an intentional behavior change (diff review required — a snapshot
 * rewrite without explanation does not review anything).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runDetection } from '../run-detection';
import { runReferenceDetection } from '../reference/engine';
import { FIXTURES, FIXTURE_DIR } from './corpus';

interface Snapshot {
  wprDetections: unknown;
  preloadedResources: unknown;
}

/** Generation mode: `WRITE_SNAPSHOTS=1` rewrites the expectations instead of asserting. */
const writing = process.env['WRITE_SNAPSHOTS'] === '1';

describe('fixture parity + expectations', () => {
  for (const fixture of FIXTURES) {
    it(`${fixture}: port ≡ reference ≡ reviewed snapshot, parsed once`, () => {
      const html = readFileSync(join(FIXTURE_DIR, fixture), 'utf8');
      const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
      let port: ReturnType<typeof runDetection>;
      try {
        port = runDetection(html);
        // One parse per pass: a second (re-parsing a copy, a fragment per
        // check) would double the pass's dominant cost.
        expect(parse).toHaveBeenCalledTimes(1);
      } finally {
        parse.mockRestore();
      }
      const reference = runReferenceDetection(html);

      const expectedPath = join(FIXTURE_DIR, `${fixture}.expected.json`);
      // Parity is asserted BEFORE any write in generation mode: a divergent
      // port must never rewrite the reviewed expectations.
      expect(port.detections).toEqual(reference.wprDetections);
      expect(port.preloadedResources).toEqual(reference.preloadedResources);
      if (writing) {
        writeFileSync(
          expectedPath,
          `${JSON.stringify(
            { wprDetections: port.detections, preloadedResources: port.preloadedResources },
            null,
            2
          )}\n`
        );
        return;
      }

      const expected = JSON.parse(readFileSync(expectedPath, 'utf8')) as Snapshot;
      expect(port.detections).toEqual(expected.wprDetections);
      expect(port.preloadedResources).toEqual(expected.preloadedResources);
    });
  }
});
