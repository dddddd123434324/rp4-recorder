'use strict';

/*
 * Checks the bundled FFmpeg binary against scripts/ffmpeg-sha256.json.
 *
 *   node scripts/verify-ffmpeg.js            checks node_modules/ffmpeg-static
 *   node scripts/verify-ffmpeg.js <dir>      checks every app.asar.unpacked FFmpeg under
 *                                            a packaged output directory (at least one)
 *
 * ffmpeg-static fetches its binary from GitHub Releases at install time with no checksum,
 * and honours environment variables that change the download, so the npm lockfile alone
 * does not pin what gets shipped.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const pinned = require('./ffmpeg-sha256.json');

function sha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(filePath)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

function findPackaged(root) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 8) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(full, depth + 1);
      else if (entry.isFile() && /^ffmpeg(\.exe)?$/i.test(entry.name)
        && full.split(path.sep).includes('app.asar.unpacked')) found.push(full);
    }
  };
  walk(root, 0);
  return found;
}

async function main() {
  const key = `${process.platform}-${process.arch}`;
  const expected = pinned.binaries[key];
  const target = process.argv[2];
  let files;
  if (target) {
    files = findPackaged(path.resolve(target));
    if (!files.length) throw new Error(`No packaged FFmpeg found under ${target}.`);
  } else {
    delete process.env.FFMPEG_BIN;
    files = [require('ffmpeg-static')];
  }
  if (!expected) {
    process.stdout.write(`No pinned FFmpeg hash for ${key}; skipped (${files.join(', ')}).\n`);
    return;
  }
  for (const file of files) {
    const actual = await sha256(file);
    if (actual !== expected) {
      throw new Error(`FFmpeg binary hash mismatch for ${file}: ${actual}, expected ${expected}.`);
    }
    process.stdout.write(`FFmpeg OK (${key}, ${pinned.release}): ${file}\n`);
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.message || error}\n`);
  process.exitCode = 1;
});
