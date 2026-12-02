// Dustline GP entrypoint (Node 22, standard library only).
//
// It hands the game in: game/ and screenshots/ from beside this file, plus
// /output/dossier.json written by the vendored make.fun library. The build
// happens in a staging directory under /tmp first and is validated there;
// the validated result is then published into the destination by replacing
// its contents in place. The destination directory itself is never removed,
// renamed, rebuilt or chmodded — only the entries inside it are replaced —
// because the grader runs with /output as a writable mount point in an
// otherwise read-only filesystem (cwd /, user 65534, 10 s wall clock) and
// cannot create a directory beside it or rename it. On failure it exits
// non-zero and leaves no partial output and no stale dossier.json behind.
// The repository directory is derived from this file's own URL, never from
// the working directory.
// Outside the grader, MAKEFUN_OUTPUT_DIR stands in for /output:
//   mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts

import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, parse, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier, DossierError } from './vendor/makefun-game.ts';
import type { DossierCaps } from './vendor/makefun-game.ts';

const here = dirname(fileURLToPath(import.meta.url));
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

// Remove a whole tree. Files copied out of the read-only repository keep
// their 0444 modes and their directories 0555, so deleting entries inside
// such a directory fails unless the directories are made writable first.
function removeTree(path: string): void {
  if (!existsSync(path)) return;
  if (lstatSync(path).isDirectory()) {
    for (const entry of readdirSync(path)) {
      removeTree(join(path, entry));
    }
    chmodSync(path, 0o700);
  }
  rmSync(path, { recursive: true, force: true });
}

// Delete every entry inside dir, leaving dir itself untouched.
function clearDir(dir: string): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    removeTree(join(dir, entry));
  }
}

// The grader reads the output as another user: files 0644, directories
// 0755. The destination itself is never chmodded.
function setOutputModes(dir: string): void {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const st = lstatSync(path);
    if (st.isDirectory()) {
      setOutputModes(path);
      chmodSync(path, 0o755);
    } else if (st.isFile()) {
      chmodSync(path, 0o644);
    }
  }
}

validateOut(out);
const staging = mkdtempSync(join(tmpdir(), 'dustline-gp-'));
let publishing = false;
try {
  cpSync(join(here, 'game'), join(staging, 'game'), { recursive: true });
  if (existsSync(join(here, 'screenshots'))) {
    cpSync(join(here, 'screenshots'), join(staging, 'screenshots'), { recursive: true });
  }
  const dossier = buildDossier(staging, caps);
  writeFileSync(join(staging, 'dossier.json'), dossier);
  // Publish in place: the destination itself is a mount point the grader
  // owns, so only its contents are replaced, never the directory.
  if (!existsSync(out)) mkdirSync(out, { recursive: true });
  publishing = true;
  clearDir(out);
  cpSync(join(staging, 'game'), join(out, 'game'), { recursive: true });
  if (existsSync(join(staging, 'screenshots'))) {
    cpSync(join(staging, 'screenshots'), join(out, 'screenshots'), { recursive: true });
  }
  cpSync(join(staging, 'dossier.json'), join(out, 'dossier.json'));
  setOutputModes(out);
  console.log(`dossier written: ${Buffer.byteLength(dossier)} bytes`);
} catch (err) {
  // A failure before publishing leaves the previous output complete, so
  // only its dossier is stale and only that goes. A failure once
  // publishing has started leaves a partial tree: clear it all. Either
  // way the destination directory itself is never touched.
  try {
    if (publishing) {
      clearDir(out);
    } else {
      rmSync(join(out, 'dossier.json'), { force: true });
    }
  } catch {
    // No output directory yet, or it cannot be cleaned: nothing to do.
  }
  if (err instanceof DossierError) {
    console.error(`main.ts: no dossier.json written: buildDossier refuses this entry: ${err.message}`);
  } else {
    console.error(err);
  }
  process.exitCode = 1;
} finally {
  // Staging lives in /tmp and is harmless if it lingers, so a cleanup
  // failure must never mask the real result.
  try {
    removeTree(staging);
  } catch {
    // Nothing to do.
  }
}
