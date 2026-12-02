// Dustline GP entrypoint (Node 22, standard library only).
//
// It hands the game in: game/ and screenshots/ from beside this file, plus
// /output/dossier.json written by the vendored make.fun library. The build
// happens in a staging directory first and is validated there; only on
// success does it replace the contents of $MAKEFUN_OUTPUT_DIR (the directory
// itself is never deleted, and no stale file survives). On failure it exits
// non-zero and leaves no stale dossier.json behind.
// Outside the grader, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts

import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier, DossierError } from './vendor/makefun-game.ts';
import type { DossierCaps } from './vendor/makefun-game.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const out = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// The scorer's own caps: only text_max_bytes shapes the bytes; the others
// refuse an entry the scorer would refuse (more than 4 screenshots or one
// over 256 KiB; more than 993 files in game/ or 48 MiB of game files in all,
// or a path under game/ over 1000 bytes).
const caps: DossierCaps = {
  text_max_bytes: 163840,
  screenshots: { max: 4, max_bytes: 262144 },
  game_max_files: 993,
  game_max_bytes: 50331648,
  game_path_max_bytes: 1000,
};

const staging = mkdtempSync(join(tmpdir(), 'dustline-gp-'));
try {
  cpSync(join(here, 'game'), join(staging, 'game'), { recursive: true });
  if (existsSync(join(here, 'screenshots'))) {
    cpSync(join(here, 'screenshots'), join(staging, 'screenshots'), { recursive: true });
  }
  const dossier = buildDossier(staging, caps);
  mkdirSync(out, { recursive: true });
  for (const entry of readdirSync(out)) {
    rmSync(join(out, entry), { recursive: true, force: true });
  }
  cpSync(join(staging, 'game'), join(out, 'game'), { recursive: true });
  cpSync(join(staging, 'screenshots'), join(out, 'screenshots'), { recursive: true });
  writeFileSync(join(out, 'dossier.json'), dossier);
  console.log(`dossier written: ${Buffer.byteLength(dossier)} bytes`);
} catch (err) {
  try {
    rmSync(join(out, 'dossier.json'), { force: true });
  } catch {
    // No output dir yet: nothing stale to remove.
  }
  if (err instanceof DossierError) {
    console.error(`main.ts: no dossier.json written: buildDossier refuses this entry: ${err.message}`);
  } else {
    console.error(err);
  }
  process.exitCode = 1;
} finally {
  rmSync(staging, { recursive: true, force: true });
}
