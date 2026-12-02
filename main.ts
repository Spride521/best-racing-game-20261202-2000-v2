// Dustline GP entrypoint (Node 22, standard library only).
//
// It hands the game in: game/ and screenshots/ from beside this file, plus
// /output/dossier.json written by the vendored make.fun library. The build
// happens in a staging directory first and is validated there; the complete
// replacement is then prepared beside the destination and swapped in, so a
// failed build never leaves a partial output behind and a failed swap leaves
// the previous output untouched. The destination is validated before
// anything is touched: never the filesystem root, the repository itself (or
// one of its parents), or the source trees being copied in. On failure it
// exits non-zero and leaves no stale dossier.json behind.
// Outside the grader, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts

import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier, DossierError } from './vendor/makefun-game.ts';
import type { DossierCaps } from './vendor/makefun-game.ts';

const here = resolve(fileURLToPath(new URL('.', import.meta.url)));
const out = resolve(process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

// Refuse a destination that publishing into would erase: the filesystem
// root, this repository (or a parent of it), or the source trees.
function validateOut(outDir: string): void {
  if (outDir === parse(outDir).root) {
    throw new Error(`refusing to publish into the filesystem root: ${outDir}`);
  }
  if (outDir === here) {
    throw new Error(`refusing to publish into the repository root: ${outDir}`);
  }
  if (here.startsWith(outDir + sep)) {
    throw new Error(`refusing to publish into a parent of the repository: ${outDir}`);
  }
  for (const src of [join(here, 'game'), join(here, 'screenshots')]) {
    if (outDir === src || outDir.startsWith(src + sep)) {
      throw new Error(`refusing to publish into the source tree: ${outDir}`);
    }
  }
  if (existsSync(outDir) && !lstatSync(outDir).isDirectory()) {
    throw new Error(`output path exists and is not a directory: ${outDir}`);
  }
}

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

validateOut(out);
const staging = mkdtempSync(join(tmpdir(), 'dustline-gp-'));
let swap: string | null = null;
let backup: string | null = null;
let published = false;
try {
  cpSync(join(here, 'game'), join(staging, 'game'), { recursive: true });
  if (existsSync(join(here, 'screenshots'))) {
    cpSync(join(here, 'screenshots'), join(staging, 'screenshots'), { recursive: true });
  }
  const dossier = buildDossier(staging, caps);
  writeFileSync(join(staging, 'dossier.json'), dossier);
  // Prepare the complete replacement beside the destination before the old
  // output is touched. Screenshots ride along exactly as staging saw
  // them, so staging and publication can never disagree about them.
  mkdirSync(dirname(out), { recursive: true });
  swap = join(dirname(out), `.dustline-gp-swap-${process.pid}`);
  mkdirSync(swap);
  cpSync(join(staging, 'game'), join(swap, 'game'), { recursive: true });
  if (existsSync(join(staging, 'screenshots'))) {
    cpSync(join(staging, 'screenshots'), join(swap, 'screenshots'), { recursive: true });
  }
  cpSync(join(staging, 'dossier.json'), join(swap, 'dossier.json'));
  // Swap: old output aside, replacement in, old output gone. If the
  // replacement rename fails, the old output is put back.
  if (existsSync(out)) {
    backup = `${out}.bak-${process.pid}`;
    renameSync(out, backup);
  }
  try {
    renameSync(swap, out);
    published = true;
    swap = null;
  } catch (err) {
    if (backup) {
      renameSync(backup, out);
      backup = null;
    }
    throw err;
  }
  try {
    if (backup) rmSync(backup, { recursive: true, force: true });
  } catch (err) {
    console.error(`warning: could not remove backup ${backup}: ${err}`);
  }
  console.log(`dossier written: ${Buffer.byteLength(dossier)} bytes`);
} catch (err) {
  if (swap) rmSync(swap, { recursive: true, force: true });
  if (!published) {
    // The old output is untouched; only make sure it cannot pass off a
    // stale dossier as this run's.
    try {
      rmSync(join(out, 'dossier.json'), { force: true });
    } catch {
      // No output dir yet: nothing stale to remove.
    }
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
