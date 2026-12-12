'use strict';

const fs = require('node:fs/promises');
const { constants: fsConstants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ffmpeg = require('./ffmpeg');
const paths = require('./paths');
const { retryTransient } = require('./fs-retry');

const RECORDING_EXTENSIONS = /\.(webm|mp4|mkv|avi)$/i;
const INDEX_FILE_NAME = 'recordings-index.json';
// Ownership records are small and must not be silently discarded by an arbitrary entry
// count: losing an old record changes a saved RP4 file into an "external" file.  Keep a
// generous byte ceiling as the actual resource guard instead.
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const STARTUP_RECOVERY_MIN_AGE_MS = 60 * 1000;

// Refuse to start a recording without some headroom, and stop cleanly rather than
// letting writes fail halfway through once the disk is nearly full.
const MIN_FREE_BYTES_TO_START = 512 * 1024 * 1024;
const MIN_FREE_BYTES_TO_CONTINUE = 128 * 1024 * 1024;
const MIN_RECOVERABLE_RECORDING_BYTES = 512;
const MAX_IPC_CHUNK_BYTES = 64 * 1024 * 1024;
const MAX_SESSION_QUEUED_BYTES = 128 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 256 * 1024 * 1024;
const MIN_LOSSLESS_FREE_BYTES_TO_START = 2 * 1024 * 1024 * 1024;
// Native BGRA frames can exceed 64 MiB on large/8K displays.  Keep the transport
// bounded, but allow one large frame in flight instead of refusing to record at all.
// The renderer deliberately drops frames when this budget is exhausted.
const MAX_LOSSLESS_FRAME_BYTES = 192 * 1024 * 1024;
const MAX_LOSSLESS_IN_FLIGHT_BYTES = 192 * 1024 * 1024;
// Mirrors the renderer's cap on unacknowledged lossless PCM audio.
const MAX_LOSSLESS_AUDIO_QUEUE_BYTES = 8 * 1024 * 1024;
const MAX_RECORDING_DURATION_MS = 24 * 60 * 60 * 1000;
const VERIFICATION_CONCURRENCY = 1;
const VERIFICATION_SHUTDOWN_TIMEOUT_MS = 5000;
const ACTIVE_RECORDING_WRITE_WINDOW_MS = 5000;
const MAX_OPTIMIZE_DEFERRAL_MS = 10 * 60 * 1000;
const OPTIMIZE_DEFERRAL_POLL_MS = 1000;
const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
// Each running app instance lists the temp files it owns in rp4-owner-<instance>.json and
// refreshes it while it records. Another instance (a second install sharing the folder)
// never touches files a live owner lists, and files a dead owner listed are recovered at
// once instead of waiting for the next launch's age threshold.
const OWNER_FILE_PATTERN = new RegExp(`^rp4-owner-(${UUID_PATTERN})\\.json$`, 'i');
const OWNER_TMP_PATTERN = new RegExp(`^rp4-owner-(${UUID_PATTERN})\\.json\\.(${UUID_PATTERN})\\.tmp$`, 'i');
const OWNER_HEARTBEAT_MS = 5000;
const OWNER_STALE_MS = 30 * 1000;
const MAX_OWNER_FILE_BYTES = 1024 * 1024;
const CONCAT_LIST_PATTERN = new RegExp(
  `^rp4-${UUID_PATTERN}\\.part\\.(?:webm|mp4|mkv)\\.concat-${UUID_PATTERN}\\.txt$`,
  'i'
);
const OPTIMIZING_FILE_PATTERN = new RegExp(
  `^(.*\\.mp4)\\.optimizing-(${UUID_PATTERN})\\.mp4$`,
  'i'
);
const BACKUP_FILE_PATTERN = new RegExp(
  `^(.*\\.(?:mp4|webm|mkv))\\.backup-${UUID_PATTERN}$`,
  'i'
);
const TEMP_RECORDING_PATTERN = new RegExp(
  `^rp4-(${UUID_PATTERN})\\.part\\.(mp4|webm|mkv)$`,
  'i'
);
const TEMP_REPAIR_PATTERN = new RegExp(
  `^rp4-(${UUID_PATTERN})\\.part\\.(mp4|webm|mkv)\\.repair-(${UUID_PATTERN})\\.(mp4|webm|mkv)$`,
  'i'
);
const LOSSLESS_FINALIZING_PATTERN = new RegExp(
  `^rp4-(${UUID_PATTERN})\\.lossless-finalizing\\.avi$`,
  'i'
);
const ARTIFACT_COMMIT_JOURNAL_PATTERN = new RegExp(
  `^rp4-(${UUID_PATTERN})\\.commit\\.json$`,
  'i'
);
const MAX_ARTIFACT_COMMIT_JOURNAL_BYTES = 64 * 1024;
function canonicalPathKey(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Background jobs are restricted to direct children of one recordings folder.  Use the
 * case-normalized file name as their identity so a configured Windows junction and its
 * real target address the same job.
 */
function recordingWorkKey(filePath) {
  const name = path.basename(path.resolve(String(filePath || '')));
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

class CanonicalPathMap extends Map {
  constructor(recordingsDir) {
    super();
    this.recordingsDir = recordingsDir;
    // File name -> stored keys, so a junction-path lookup does not scan the whole index.
    this.keysByName = new Map();
  }

  key(key) { return canonicalPathKey(key); }

  findKey(key) {
    const direct = this.key(key);
    if (super.has(direct)) return direct;
    // `realpath()` in destructive IPC paths resolves a Windows junction, while the
    // index intentionally keeps the user-selected display path. Match the same direct
    // child name only when the stored path belongs to that configured directory.
    const name = path.basename(direct);
    const candidates = this.keysByName?.get(name);
    if (!candidates) return direct;
    const configured = canonicalPathKey(this.recordingsDir());
    for (const storedKey of candidates) {
      if (path.dirname(storedKey) === configured) return storedKey;
    }
    return direct;
  }

  get(key) { return super.get(this.findKey(key)); }

  set(key, value) {
    const storedKey = this.key(key);
    // Map's constructor never calls set here, but guard the index being undefined anyway.
    if (this.keysByName) {
      const name = path.basename(storedKey);
      if (!this.keysByName.has(name)) this.keysByName.set(name, new Set());
      this.keysByName.get(name).add(storedKey);
    }
    return super.set(storedKey, value);
  }

  has(key) { return super.has(this.findKey(key)); }

  delete(key) {
    const storedKey = this.findKey(key);
    const deleted = super.delete(storedKey);
    if (deleted && this.keysByName) {
      const name = path.basename(storedKey);
      const keys = this.keysByName.get(name);
      keys?.delete(storedKey);
      if (keys && keys.size === 0) this.keysByName.delete(name);
    }
    return deleted;
  }

  clear() {
    this.keysByName?.clear();
    return super.clear();
  }
}

async function mapWithConcurrency(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function recoveryOriginalName(fileName) {
  const optimizing = OPTIMIZING_FILE_PATTERN.exec(String(fileName || ''));
  if (optimizing) return optimizing[1];
  const backup = BACKUP_FILE_PATTERN.exec(String(fileName || ''));
  return backup?.[1] || null;
}

function timestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate())
  ].join('-') + '_' + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('-');
}

/**
 * Strips characters Windows rejects in file names, plus trailing dots and spaces which
 * Windows silently discards. Window titles reach this function, so it must be defensive.
 */
function sanitizeName(value, fallback = 'capture') {
  const cleaned = String(value || '')
    // Control characters are stripped deliberately: window titles reach this function and
    // Windows rejects them in file names.
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, '');

  if (!cleaned) return fallback;

  // Reserved DOS device names cannot be used even with an extension.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(cleaned)) return `_${cleaned}`;
  return cleaned;
}

function containerFromMimeType(mimeType) {
  const value = String(mimeType || '').toLowerCase();
  if (value.includes('video/mp4')) return 'mp4';
  if (value.includes('x-matroska')) return 'mkv';
  return 'webm';
}

function videoCodecFromMimeType(mimeType) {
  const value = String(mimeType || '').toLowerCase();
  if (value.includes('avc1') || value.includes('h264')) return 'h264';
  if (value.includes('vp9')) return 'vp9';
  if (value.includes('vp8')) return 'vp8';
  if (value.includes('av01')) return 'av1';
  return 'unknown';
}

function audioCodecFromMimeType(mimeType) {
  const value = String(mimeType || '').toLowerCase();
  if (value.includes('mp4a') || value.includes('aac')) return 'aac';
  if (value.includes('opus')) return 'opus';
  if (value.includes('vorbis')) return 'vorbis';
  return 'unknown';
}

function boundedString(value, maxLength = 160) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : undefined;
}

function boundedNumber(value, min, max, { integer = false } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number)) return undefined;
  const bounded = Math.max(min, Math.min(max, number));
  return integer ? Math.round(bounded) : bounded;
}

/** Strict renderer-to-main metadata boundary: unknown and oversized fields are dropped. */
function normalizeRecordingMeta(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const output = {};
  const strings = {
    mode: 32,
    modeLabel: 96,
    sourceName: 160,
    format: 12,
    mimeType: 160,
    encoderPreset: 24
  };
  for (const [key, maxLength] of Object.entries(strings)) {
    const normalized = boundedString(source[key], maxLength);
    if (normalized !== undefined) output[key] = normalized;
  }
  const numbers = {
    width: [1, 16384, true],
    height: [1, 16384, true],
    fps: [1, 480, false],
    bitrateMbps: [0.1, 1000, false],
    audioBitrateKbps: [8, 1024, false],
    audioSampleRate: [8000, 192000, true],
    audioChannels: [1, 8, true],
    requestedFps: [1, 480, false],
    effectiveFps: [0, 480, false],
    capturedFrames: [0, 24 * 60 * 60 * 480, true],
    inputFrames: [0, 24 * 60 * 60 * 480, true],
    droppedFrames: [0, 24 * 60 * 60 * 480, true],
    firstFrameTimestampUs: [0, Number.MAX_SAFE_INTEGER, true],
    lastFrameTimestampUs: [0, Number.MAX_SAFE_INTEGER, true],
    durationMs: [0, 24 * 60 * 60 * 1000, true],
    trimRecentMs: [0, 24 * 60 * 60 * 1000, true],
    trimEndOffsetMs: [0, 24 * 60 * 60 * 1000, true]
  };
  for (const [key, [min, max, integer]] of Object.entries(numbers)) {
    const normalized = boundedNumber(source[key], min, max, { integer });
    if (normalized !== undefined) output[key] = normalized;
  }
  // Where each clip epoch's overlapped tail is cut at the join (ms in that epoch's own
  // timeline). null means keep the whole epoch.
  if (Array.isArray(source.segmentOutpointsMs) && source.segmentOutpointsMs.length <= 1025) {
    // Out-of-range values are dropped, not clamped: a clamped cut point would cut a
    // segment somewhere the renderer never asked for.
    const outpoints = source.segmentOutpointsMs.map((item) => (
      Number.isInteger(item) && item >= 1 && item <= 24 * 60 * 60 * 1000 ? item : null
    ));
    if (outpoints.some((item) => item !== null)) output.segmentOutpointsMs = outpoints;
  }
  for (const key of [
    'clip',
    'segmentedClip',
    'lossless',
    'hardwareEncoding',
    'performanceDegraded',
    'audioPadded',
    'requestedSystemAudio',
    'hasSystemAudio',
    'requestedMic',
    'hasMic'
  ]) {
    if (typeof source[key] === 'boolean') output[key] = source[key];
  }
  return output;
}

async function statFile(filePath) {
  try {
    return await fs.stat(filePath);
  } catch {
    return null;
  }
}

/*
 * Lossless frame timeline.
 *
 * Frames reach the raw file only when the disk keeps up, so a slow stretch leaves a gap in
 * capture time. Muxing every stored frame at one average rate spread those gaps across
 * the whole file and pulled the picture away from the audio. Instead each frame is placed
 * on the nominal-fps grid by its capture timestamp, and a frame that is followed by a gap
 * is repeated at mux time to fill it. Only exceptions are stored (frame index -> number
 * of grid slots it fills, 0 for a frame that landed in an already-filled slot).
 */
function createLosslessTimeline() {
  return { frames: 0, nextSlot: 0, repeats: new Map(), valid: true };
}

function placeLosslessFrame(timeline, { fps, firstTimestampUs, timestampUs }) {
  if (!timeline) return;
  const index = timeline.frames;
  timeline.frames += 1;
  if (!timeline.valid) return;
  if (timestampUs == null || firstTimestampUs == null || !(fps > 0)) {
    timeline.valid = false;
    return;
  }
  let slot = index === 0 ? 0 : Math.round((timestampUs - firstTimestampUs) * fps / 1e6);
  if (slot < timeline.nextSlot - 1) {
    timeline.repeats.set(index, 0);
    return;
  }
  // Absorb one slot of timestamp jitter instead of dropping the frame.
  slot = Math.max(slot, timeline.nextSlot);
  if (slot > timeline.nextSlot && index > 0) {
    const previous = index - 1;
    const filled = timeline.repeats.has(previous) ? timeline.repeats.get(previous) : 1;
    timeline.repeats.set(previous, filled + slot - timeline.nextSlot);
  }
  timeline.nextSlot = slot + 1;
}

/**
 * Returns how to mux a lossless session on the nominal grid, or null to keep the legacy
 * average-rate mux (recovered sessions, missing timestamps, implausible timelines).
 */
function planLosslessTimeline(timeline, { frameCount, fps, durationMs }) {
  if (!timeline?.valid || !(fps > 0) || frameCount < 1 || timeline.frames !== frameCount) {
    return null;
  }
  const targetSlots = Math.max(1, Math.round(durationMs * fps / 1000));
  if (timeline.nextSlot > targetSlots * 1.1 + fps) return null;
  // Hold the last picture when more than a second of frames is missing at the end, so
  // the audio for that stretch is not cut by -shortest.
  const shortfall = targetSlots - timeline.nextSlot;
  const tailRepeats = shortfall > fps ? shortfall : 0;
  return {
    totalSlots: timeline.nextSlot + tailRepeats,
    tailRepeats,
    repeats: timeline.repeats,
    needsFeed: tailRepeats > 0 || timeline.repeats.size > 0
  };
}

async function readExactly(handle, buffer, position) {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
    if (!bytesRead) throw new Error('무압축 원본 프레임 파일이 예상보다 짧습니다.');
    offset += bytesRead;
  }
}

/** Streams the raw frames to FFmpeg, repeating or skipping them as the plan says. */
async function feedLosslessFrames(stream, { rawPath, frameBytes, frameCount, plan }) {
  const handle = await fs.open(rawPath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(frameBytes);
    for (let index = 0; index < frameCount; index += 1) {
      let count = plan.repeats.has(index) ? plan.repeats.get(index) : 1;
      if (index === frameCount - 1) count += plan.tailRepeats;
      if (count <= 0) continue;
      await readExactly(handle, buffer, index * frameBytes);
      for (let repeat = 0; repeat < count; repeat += 1) {
        await ffmpeg.writeToStream(stream, buffer);
      }
    }
  } finally {
    await handle.close().catch(() => {});
  }
}

function boundedDurationMs(value, fallback = 0) {
  const preferred = Number(value);
  const fallbackValue = Number(fallback);
  const source = Number.isFinite(preferred) && preferred >= 0
    ? preferred
    : Number.isFinite(fallbackValue) && fallbackValue >= 0 ? fallbackValue : 0;
  return Math.max(0, Math.min(MAX_RECORDING_DURATION_MS, Math.round(source)));
}

function normalizeStagedIdentity(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const size = Number(value.size);
  if (!Number.isSafeInteger(size) || size < 0) return null;
  const normalizeTimestamp = (timestamp) => {
    const number = Number(timestamp);
    return Number.isFinite(number) && number >= 0 ? Math.round(number) : null;
  };
  const mtimeMs = normalizeTimestamp(value.mtimeMs);
  const birthtimeMs = normalizeTimestamp(value.birthtimeMs);
  const dev = typeof value.dev === 'string' ? value.dev : null;
  const ino = typeof value.ino === 'string' ? value.ino : null;
  if (dev && ino && dev.length <= 64 && ino.length <= 64) {
    return {
      size,
      dev,
      ino,
      ...(mtimeMs != null ? { mtimeMs } : {}),
      ...(birthtimeMs != null ? { birthtimeMs } : {})
    };
  }
  const sha256 = typeof value.sha256 === 'string' ? value.sha256.toLowerCase() : null;
  if (sha256 && /^[a-f0-9]{64}$/.test(sha256)) return { size, sha256 };
  return null;
}

function normalizeContentIdentity(value) {
  const identity = normalizeStagedIdentity(value);
  if (!identity?.sha256) return null;
  return { size: identity.size, sha256: identity.sha256 };
}

async function hashFile(filePath) {
  const handle = await fs.open(filePath, 'r');
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  try {
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Exact device and file ID as decimal strings (64-bit NTFS IDs exceed 2^53). */
async function fileIdStrings(filePath) {
  try {
    const stats = await fs.stat(filePath, { bigint: true });
    return { dev: stats.dev.toString(), ino: stats.ino.toString() };
  } catch {
    return null;
  }
}

async function fileIdentity(filePath) {
  const initial = await statFile(filePath);
  if (!initial?.isFile()) return null;
  const size = Number(initial.size);
  if (!Number.isSafeInteger(size) || size < 0) return null;
  const timestamps = {
    ...(Number.isFinite(initial.mtimeMs) ? { mtimeMs: Math.round(initial.mtimeMs) } : {}),
    ...(Number.isFinite(initial.birthtimeMs) ? { birthtimeMs: Math.round(initial.birthtimeMs) } : {})
  };
  const ids = await fileIdStrings(filePath);
  if (!ids) return null;
  const { dev, ino } = ids;
  // NTFS and the supported POSIX filesystems expose a stable file ID. This avoids
  // hashing multi-gigabyte lossless AVI files merely to prove a committed hard-link.
  if (/^\d+$/.test(dev) && /^\d+$/.test(ino) && dev !== '0' && ino !== '0') {
    return { size, dev, ino, ...timestamps };
  }

  const sha256 = await hashFile(filePath);
  const final = await statFile(filePath);
  if (!final?.isFile() || Number(final.size) !== size
    || Math.round(final.mtimeMs) !== Math.round(initial.mtimeMs)) return null;
  return { size, sha256, ...timestamps };
}

async function fileMatchesIdentity(filePath, expectedValue) {
  const expected = normalizeStagedIdentity(expectedValue);
  if (!expected) return false;
  const stats = await statFile(filePath);
  if (!stats?.isFile() || Number(stats.size) !== expected.size) return false;
  if (expected.dev && expected.ino) {
    const ids = await fileIdStrings(filePath);
    return Boolean(ids) && ids.dev === expected.dev && ids.ino === expected.ino
      && (expected.mtimeMs == null || Math.round(stats.mtimeMs) === expected.mtimeMs)
      && (expected.birthtimeMs == null || Math.round(stats.birthtimeMs) === expected.birthtimeMs);
  }
  const sha256 = await hashFile(filePath);
  const final = await statFile(filePath);
  return Boolean(final?.isFile() && Number(final.size) === expected.size && sha256 === expected.sha256);
}

async function contentIdentity(filePath) {
  const initial = await statFile(filePath);
  if (!initial?.isFile()) return null;
  const sha256 = await hashFile(filePath);
  const final = await statFile(filePath);
  if (!final?.isFile() || Number(final.size) !== Number(initial.size)
    || Math.round(final.mtimeMs) !== Math.round(initial.mtimeMs)) return null;
  return { size: Number(initial.size), sha256 };
}

/**
 * The content identity already known from a file identity: set only when the file
 * system has no stable file ID and the identity therefore carries a SHA-256.
 */
function contentIdentityFromFileIdentity(identity) {
  return identity?.sha256 ? { size: identity.size, sha256: identity.sha256 } : null;
}

async function fileMatchesContentIdentity(filePath, expectedValue) {
  const expected = normalizeContentIdentity(expectedValue);
  if (!expected) return false;
  const actual = await contentIdentity(filePath);
  return Boolean(actual && actual.size === expected.size && actual.sha256 === expected.sha256);
}

async function writeJsonAtomic(filePath, value) {
  const temporary = `${filePath}.tmp-${crypto.randomUUID()}`;
  let handle = null;
  try {
    handle = await fs.open(temporary, 'wx');
    await handle.writeFile(JSON.stringify(value), 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await retryTransient(() => fs.rename(temporary, filePath));
  } finally {
    await handle?.close().catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

async function freeBytes(target) {
  try {
    const stats = await fs.statfs(target);
    return Number(stats.bsize) * Number(stats.bavail);
  } catch {
    return null;
  }
}

/**
 * Appends " (2)", " (3)" … until the name is free. The previous build derived names from
 * a one-second timestamp only, so two recordings started in the same second truncated
 * each other's files.
 */
async function uniquePath(dir, baseName, extension) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const suffix = attempt === 0 ? '' : ` (${attempt + 1})`;
    const candidate = path.join(dir, `${baseName}${suffix}.${extension}`);
    if (!(await paths.pathExists(candidate))) return candidate;
  }
  return path.join(dir, `${baseName}_${crypto.randomUUID().slice(0, 8)}.${extension}`);
}

function numberedPath(dir, baseName, extension, attempt) {
  const suffix = attempt === 0 ? '' : ` (${attempt + 1})`;
  return path.join(dir, `${baseName}${suffix}.${extension}`);
}

/**
 * Commits an app-owned staging file without replacing an existing user file.
 *
 * RP4's staging directory is a direct child of the recordings directory, so an NTFS
 * hard link followed by unlinking the staging name is O(1): no second copy, no extra
 * full-file disk reservation, and no overwrite race.  A filesystem without hard-link
 * support gets an explicit exclusive-copy fallback with enough free-space headroom.
 */
async function commitFileNoClobber(from, target, { onCopyPrepared } = {}) {
  const sourceIdentity = await fileIdentity(from);
  if (!sourceIdentity) {
    throw codedError('INVALID_STAGING_FILE', '안전하게 커밋할 임시 파일을 확인할 수 없습니다.');
  }
  let committedByHardLink = false;
  let sourceContentIdentity;
  try {
    await fs.link(from, target);
    committedByHardLink = true;
  } catch (error) {
    // EEXIST is a real no-clobber conflict and ENOENT a missing source or directory.
    // Every other failure (EXDEV, EPERM, ENOTSUP, and the codes FAT32/exFAT or network
    // shares map CreateHardLinkW failures to, such as EINVAL, EISDIR or ENOSYS) is
    // treated as "no hard-link support" and gets the exclusive-copy fallback.
    if (error?.code === 'EEXIST' || error?.code === 'ENOENT') throw error;

    const source = await statFile(from);
    if (!source?.isFile()) throw error;
    const available = await freeBytes(path.dirname(target));
    const required = source.size + MIN_FREE_BYTES_TO_CONTINUE;
    if (available != null && available < required) {
      throw codedError(
        'INSUFFICIENT_COMMIT_SPACE',
        '저장 파일을 안전하게 마무리할 여유 공간이 부족합니다.'
      );
    }
    // Non-NTFS/network filesystems may not support hard links. Preserve no-clobber
    // semantics there even though the fallback necessarily copies the file once.  A copy
    // receives a new filesystem ID, so verify content rather than comparing its inode to
    // the staging file's inode.
    sourceContentIdentity = await contentIdentity(from);
    if (!sourceContentIdentity || !(await fileMatchesIdentity(from, sourceIdentity))) {
      throw codedError('STAGING_FILE_CHANGED', '임시 파일이 복사 준비 중 변경되었습니다.');
    }
    // A durable caller records this before the fallback copy begins.  If the process
    // dies after the exclusive copy, recovery can still prove that the target is the
    // already-committed staging content instead of publishing a duplicate take.
    await onCopyPrepared?.(sourceContentIdentity);
    await fs.copyFile(from, target, fsConstants.COPYFILE_EXCL);
    // The exclusive copy created `target`, so from here on it is ours. Remove it when a
    // later step fails instead of leaving a truncated file under the final name, which
    // recovery would then skip with EEXIST and publish a second copy beside.
    try {
      // `copyFile` completion alone is not a durability boundary on every network or
      // removable filesystem. Flush the new target before allowing the staging source to go.
      const copiedHandle = await fs.open(target, 'r+');
      try {
        await copiedHandle.sync();
      } finally {
        await copiedHandle.close().catch(() => {});
      }
      if (!(await fileMatchesContentIdentity(target, sourceContentIdentity))
        || !(await fileMatchesContentIdentity(from, sourceContentIdentity))) {
        throw codedError('STAGING_FILE_CHANGED', '임시 파일이 복사 중 변경되어 결과를 확인할 수 없습니다.');
      }
    } catch (copyError) {
      await retryTransient(() => fs.rm(target, { force: true })).catch(() => {});
      throw copyError;
    }
  }
  if (committedByHardLink && !(await fileMatchesIdentity(target, sourceIdentity))) {
    // The app never overwrites this destination, so leave it in place for inspection if
    // another process altered either path during the handoff; do not risk deleting it.
    throw codedError('STAGING_FILE_CHANGED', '임시 파일이 커밋 중 변경되어 결과를 확인할 수 없습니다.');
  }
  // Do not unlink a new file that happened to replace the staging path after the
  // hard-link/copy completed. The committed target remains valid either way.
  let sourceRemoved = !(await statFile(from));
  if (!sourceRemoved && await fileMatchesIdentity(from, sourceIdentity)) {
    await retryTransient(() => fs.rm(from, { force: true })).catch(() => {});
    sourceRemoved = !(await statFile(from));
  }
  return {
    target,
    sourceRemoved,
    sourceIdentity,
    sourceContentIdentity
  };
}

async function commitStagedFileToUnique(from, dir, baseName, extension) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const target = numberedPath(dir, baseName, extension, attempt);
    try {
      return await moveFile(from, target);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
  return commitStagedFileToUnique(
    from,
    dir,
    `${baseName}_${crypto.randomUUID().slice(0, 8)}`,
    extension
  );
}

async function recordingStagingPath(recordingsDir, extension) {
  const tempDir = await paths.ensureOwnedTempDir(recordingsDir);
  return path.join(tempDir, `rp4-${crypto.randomUUID()}.part.${extension}`);
}

/**
 * Moves only when the destination did not appear concurrently. A move whose source
 * could not be removed (a player or scanner holds it open without delete sharing) is
 * rolled back and reported, instead of silently turning into a copy that leaves both
 * names behind.
 */
async function moveFile(from, to) {
  const result = await commitFileNoClobber(from, to);
  if (result.sourceRemoved) return result.target;
  // A different file now at the source path means our file did move.
  if (!(await fileMatchesIdentity(from, result.sourceIdentity))) return result.target;
  const targetIsOurs = result.sourceContentIdentity
    ? await fileMatchesContentIdentity(to, result.sourceContentIdentity)
    : await fileMatchesIdentity(to, result.sourceIdentity);
  if (targetIsOurs) await retryTransient(() => fs.rm(to, { force: true })).catch(() => {});
  throw codedError(
    'SOURCE_NOT_REMOVED',
    '다른 프로그램이 원본 파일을 사용 중이라 이동하지 못했습니다.'
  );
}

function isDirectChildPath(parent, candidate) {
  if (typeof parent !== 'string' || typeof candidate !== 'string') return false;
  return path.dirname(path.resolve(candidate)).toLowerCase() === path.resolve(parent).toLowerCase();
}

function artifactSourcePath(tempDir, source) {
  if (!source || typeof source.name !== 'string' || path.basename(source.name) !== source.name) {
    return null;
  }
  return path.join(tempDir, source.name);
}

function normalizeArtifactSource(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const name = typeof value.name === 'string' && value.name.length > 0
    && value.name.length <= 255 && path.basename(value.name) === value.name
    ? value.name : null;
  const identity = normalizeStagedIdentity(value.identity);
  if (!name || !identity) return null;
  const content = normalizeContentIdentity(value.contentIdentity);
  return { name, identity, ...(content ? { contentIdentity: content } : {}) };
}

function normalizeArtifactJournal(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) return null;
  const targetName = typeof value.targetName === 'string' && value.targetName.length > 0
    && value.targetName.length <= 255 && path.basename(value.targetName) === value.targetName
    && RECORDING_EXTENSIONS.test(value.targetName)
    ? value.targetName : null;
  const baseName = typeof value.baseName === 'string' && value.baseName.length > 0
    && value.baseName.length <= 255 && path.basename(value.baseName) === value.baseName
    ? value.baseName : null;
  const extension = typeof value.extension === 'string' && /^(mp4|webm|mkv|avi)$/i.test(value.extension)
    ? value.extension.toLowerCase() : null;
  const source = normalizeArtifactSource(value.source);
  const cleanupSources = Array.isArray(value.cleanupSources)
    ? value.cleanupSources.map(normalizeArtifactSource).filter(Boolean) : [];
  if (!targetName || !baseName || !extension || !source) return null;
  const names = new Set();
  for (const entry of [source, ...cleanupSources]) {
    if (names.has(entry.name.toLowerCase())) return null;
    names.add(entry.name.toLowerCase());
  }
  return {
    version: 1,
    state: value.state === 'cleanup-pending' ? 'cleanup-pending' : 'ready-to-commit',
    targetName,
    baseName,
    extension,
    source,
    cleanupSources,
    ...(value.meta && typeof value.meta === 'object' && !Array.isArray(value.meta)
      ? { meta: normalizeRecordingMeta(value.meta) } : {}),
    ...(Number.isFinite(Number(value.durationMs))
      ? { durationMs: boundedDurationMs(value.durationMs) } : {})
  };
}

/** Opens only a direct regular-file child of an app-owned directory. */
/**
 * Whether a process with this id exists. A reused id only makes an owner look alive,
 * which keeps its files protected until the owner file goes stale; it never deletes.
 */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function openOwnedRegularFile(ownedDir, filePath, flags, { optional = false } = {}) {
  // BigInt stats keep 64-bit NTFS file IDs exact; as Numbers they lose precision.
  const item = await fs.lstat(filePath, { bigint: true }).catch((error) => {
    if (optional && error?.code === 'ENOENT') return null;
    throw error;
  });
  if (!item) return null;
  if (!item.isFile() || item.isSymbolicLink()) {
    throw new Error('임시 녹화 파일이 안전한 일반 파일이 아닙니다.');
  }

  const [realDir, realFile] = await Promise.all([
    fs.realpath(ownedDir),
    fs.realpath(filePath)
  ]);
  if (path.dirname(realFile).toLowerCase() !== realDir.toLowerCase()
    || path.basename(realFile).toLowerCase() !== path.basename(filePath).toLowerCase()) {
    throw new Error('임시 녹화 파일이 앱 소유 폴더를 벗어났습니다.');
  }

  const handle = await fs.open(realFile, flags);
  try {
    const stats = await handle.stat();
    const opened = await handle.stat({ bigint: true });
    const current = await fs.lstat(filePath, { bigint: true });
    if (!stats.isFile() || !current.isFile() || current.isSymbolicLink()
      || (item.dev && current.dev && item.dev !== current.dev)
      || (item.ino && current.ino && item.ino !== current.ino)
      || (opened.dev && current.dev && opened.dev !== current.dev)
      || (opened.ino && current.ino && opened.ino !== current.ino)) {
      throw new Error('임시 녹화 파일이 검사 중 변경되었습니다.');
    }
    return { handle, stats, filePath: realFile };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

/**
 * Replaces a saved recording without ever deleting the only good copy first.
 * The backup path is included on failures so recovery remains possible even when a
 * second filesystem error prevents the rollback.
 */
async function replaceFileSafely(original, replacement, {
  move = moveFile,
  remove = (filePath) => fs.rm(filePath, { force: true }),
  validate = null,
  expectedOriginalIdentity = null,
  backupPath = null
} = {}) {
  const backup = backupPath || `${original}.backup-${crypto.randomUUID()}`;
  const originalIdentity = normalizeStagedIdentity(expectedOriginalIdentity)
    || await fileIdentity(original);
  if (!originalIdentity || !(await fileMatchesIdentity(original, originalIdentity))) {
    throw codedError('SOURCE_CHANGED', '최적화할 원본 파일이 변경되어 교체하지 않았습니다.');
  }
  if (!(await fileIdentity(replacement))) {
    throw codedError('INVALID_REPLACEMENT_FILE', '교체할 최적화 파일을 확인할 수 없습니다.');
  }
  // Check once more immediately before the destructive move.  The move implementation
  // also retains no-clobber semantics, but a recording can live in a sync folder where a
  // different process swaps the original path during a long FFmpeg pass.
  if (!(await fileMatchesIdentity(original, originalIdentity))) {
    throw codedError('SOURCE_CHANGED', '최적화 중 원본 파일이 변경되어 교체하지 않았습니다.');
  }
  await move(original, backup);
  const backupIdentity = await fileIdentity(backup);
  if (!backupIdentity) {
    throw codedError('BACKUP_CHANGED', '교체 전 원본 백업을 확인할 수 없습니다.');
  }
  let replacementMoved = false;
  let committedReplacementIdentity = null;

  try {
    await move(replacement, original);
    replacementMoved = true;
    committedReplacementIdentity = await fileIdentity(original);
    if (!committedReplacementIdentity) {
      throw codedError('REPLACEMENT_CHANGED', '교체된 파일을 확인할 수 없습니다.');
    }
    if (validate) await validate(original);
    if (!(await fileMatchesIdentity(original, committedReplacementIdentity))) {
      throw codedError('REPLACEMENT_CHANGED', '교체 파일이 검증 중 변경되었습니다.');
    }
  } catch (error) {
    try {
      if (replacementMoved) {
        if (!committedReplacementIdentity
          || !(await fileMatchesIdentity(original, committedReplacementIdentity))) {
          throw codedError(
            'REPLACEMENT_CHANGED',
            '교체 중인 파일이 변경되어 기존 파일을 안전하게 복원할 수 없습니다.'
          );
        }
        await remove(original);
      }
      await move(backup, original);
      if (!(await fileMatchesIdentity(original, backupIdentity))) {
        throw codedError('BACKUP_CHANGED', '복원된 원본 파일을 확인할 수 없습니다.');
      }
    } catch (restoreError) {
      error.restoreError = restoreError;
      error.backupPath = backup;
    }
    throw error;
  }

  try {
    await remove(backup);
  } catch {
    // A stale backup costs disk space but is safer than failing a successful save.
  }
}

async function writeUniqueFile(dir, baseName, extension, buffer) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const suffix = attempt === 0 ? '' : ` (${attempt + 1})`;
    const candidate = path.join(dir, `${baseName}${suffix}.${extension}`);
    let handle;
    try {
      handle = await fs.open(candidate, 'wx');
    } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }

    try {
      await handle.writeFile(buffer);
      return candidate;
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.rm(candidate, { force: true }).catch(() => {});
      throw error;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  return writeUniqueFile(dir, `${baseName}_${crypto.randomUUID().slice(0, 8)}`, extension, buffer);
}

function toBoundedBuffer(value, maxBytes) {
  const view = value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : ArrayBuffer.isView(value) ? value : null;
  const bytes = Number(view?.byteLength || 0);
  if (!view || bytes === 0 || bytes > maxBytes) {
    throw new Error('허용되지 않은 바이너리 데이터입니다.');
  }
  return Buffer.from(view.buffer, view.byteOffset, view.byteLength);
}

async function writeAtomicScreenshot(dir, format, buffer) {
  const id = crypto.randomUUID();
  const filePath = path.join(dir, `${timestamp()}_screenshot_${id.slice(0, 8)}.${format}`);
  const temporary = path.join(dir, `.rp4-screenshot-${id}.part`);
  let handle = null;
  try {
    handle = await fs.open(temporary, 'wx');
    await handle.writeFile(buffer);
    await handle.sync();
    await handle.close();
    handle = null;
    await retryTransient(() => fs.rename(temporary, filePath));
    return filePath;
  } catch (error) {
    await handle?.close().catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function pruneThumbnailCache(cacheDir, maxEntries = 256) {
  const entries = await fs.readdir(cacheDir, { withFileTypes: true }).catch(() => []);
  const candidates = await Promise.all(entries
    .filter((entry) => entry.isFile() && /^rp4-thumb-[0-9a-f]{64}\.jpg$/i.test(entry.name))
    .map(async (entry) => {
      const filePath = path.join(cacheDir, entry.name);
      const stats = await statFile(filePath);
      return stats ? { filePath, usedAt: Math.max(stats.atimeMs, stats.mtimeMs) } : null;
    }));
  const stale = candidates.filter(Boolean)
    .sort((a, b) => b.usedAt - a.usedAt)
    .slice(maxEntries);
  await Promise.allSettled(stale.map((entry) => fs.rm(entry.filePath, { force: true })));
}

class RecordingManager {
  /**
   * @param {object} options
   * @param {import('./settings').SettingsStore} options.settings
   * @param {(channel: string, payload: unknown) => void} options.emit
   */
  constructor({ settings, emit, move = moveFile, maxSessionQueuedBytes = MAX_SESSION_QUEUED_BYTES }) {
    this.settings = settings;
    this.emit = emit || (() => {});
    this.sessions = new Map();
    this.losslessSessions = new Map();
    this.finalizing = new Map();
    this.metadata = new CanonicalPathMap(() => this.settings.recordingsDir);
    this.contentMatchCache = new Map();
    this.reconciling = false;
    this.recovering = false;
    this.shutdownAbandoned = false;
    this.optimizeQueue = [];
    this.optimizing = false;
    this.optimizingFilePath = null;
    this.optimizingFileKey = null;
    this.optimizingJobId = null;
    this.optimizeDrainPromise = null;
    this.optimizationCancelled = false;
    this.indexChain = Promise.resolve();
    this.indexDirty = false;
    this.thumbnailQueue = Promise.resolve();
    this.thumbnailInflight = new Map();
    this.thumbnailJobs = new Map();
    this.screenshotJobs = new Set();
    this.verificationQueue = [];
    this.verificationJobs = new Map();
    this.verificationRunning = new Map();
    this.verificationCancelled = false;
    this.deletingFiles = new Set();
    this.startingWebContentsIds = new Set();
    // Creating a staging file and publishing it in `sessions` must be atomic relative to
    // startup recovery.  This deliberately serializes only the short state transitions;
    // the long-running recording/FFmpeg work remains asynchronous.
    this.fileMutationChain = Promise.resolve();
    this.startupRecoveryPromise = null;
    // While the startup recovery holds the file-mutation gate, a new recording may start
    // beside it: the startup sweep only touches temp files older than
    // STARTUP_RECOVERY_MIN_AGE_MS and skips active session paths, so a fresh staging file
    // is never a candidate. The recovery waits for these reservations before it releases
    // the gate, so everything queued after it still runs strictly in order.
    this.startupRecoveryActive = false;
    this.recoveryBypassChain = Promise.resolve();
    this.instanceId = crypto.randomUUID();
    this.ownerFiles = new Set();
    this.ownerTimer = null;
    this.ownerChain = Promise.resolve();
    this.moveFile = move;
    this.maxSessionQueuedBytes = Math.max(1, Number(maxSessionQueuedBytes) || MAX_SESSION_QUEUED_BYTES);
  }

  get activeCount() {
    return this.sessions.size + this.losslessSessions.size;
  }

  hasActiveSessions() {
    return this.sessions.size > 0 || this.losslessSessions.size > 0;
  }

  /** True while a recording has received data in the last few seconds. */
  isRecordingActively(now = Date.now()) {
    for (const session of [...this.sessions.values(), ...this.losslessSessions.values()]) {
      if (!session.failed && Number.isFinite(session.lastWriteAt)
        && now - session.lastWriteAt < ACTIVE_RECORDING_WRITE_WINDOW_MS) {
        return true;
      }
    }
    return false;
  }

  /**
   * Holds background optimization while a recording is receiving data, so its decode
   * and remux do not compete with the live encoder. Bounded so a long clip-mode session
   * cannot postpone it forever.
   */
  async waitForRecordingIdle() {
    const deadline = Date.now() + MAX_OPTIMIZE_DEFERRAL_MS;
    while (!this.optimizationCancelled && Date.now() < deadline && this.isRecordingActively()) {
      await new Promise((resolve) => setTimeout(resolve, OPTIMIZE_DEFERRAL_POLL_MS));
    }
  }

  hasPendingRecordings() {
    return this.startingWebContentsIds.size > 0 || this.sessions.size > 0
      || this.losslessSessions.size > 0
      || this.finalizing.size > 0 || this.screenshotJobs.size > 0;
  }

  hasPendingFileMutations() {
    return this.hasPendingRecordings()
      || this.optimizing
      || this.reconciling
      || this.recovering
      || this.optimizeQueue.length > 0
      || this.verificationJobs.size > 0;
  }

  runFileMutation(task) {
    const result = this.fileMutationChain.then(task, task);
    this.fileMutationChain = result.catch(() => {});
    return result;
  }

  /**
   * Reserve a new recording. During the startup recovery the reservation runs beside the
   * sweep instead of waiting minutes for a large recovery to finish (see constructor).
   * The flag check and the enqueue happen synchronously so the recovery cannot release
   * the gate between them.
   */
  runStartReservation(task) {
    if (!this.startupRecoveryActive) return this.runFileMutation(task);
    const result = this.recoveryBypassChain.then(task, task);
    this.recoveryBypassChain = result.catch(() => {});
    return result;
  }

  /** Raw active temp paths grouped by their directory. */
  activeTempPathsByDir() {
    const groups = new Map();
    const add = (filePath) => {
      const dir = path.dirname(filePath);
      const key = canonicalPathKey(dir);
      if (!groups.has(key)) groups.set(key, { dir, names: new Set() });
      groups.get(key).names.add(path.basename(filePath));
    };
    for (const session of this.sessions.values()) this.sessionTempPaths(session).forEach(add);
    for (const session of this.losslessSessions.values()) this.sessionTempPaths(session).forEach(add);
    for (const entry of this.finalizing.values()) (entry.paths || []).forEach(add);
    return groups;
  }

  /** Refresh the owner files now, and keep refreshing while anything is active. */
  touchOwnerHeartbeat() {
    if (!this.ownerTimer && !this.shutdownAbandoned) {
      this.ownerTimer = setInterval(() => this.touchOwnerHeartbeat(), OWNER_HEARTBEAT_MS);
      this.ownerTimer.unref?.();
    }
    this.ownerChain = this.ownerChain.then(() => this.writeOwnerFiles()).catch(() => {});
    return this.ownerChain;
  }

  async writeOwnerFiles() {
    const groups = this.activeTempPathsByDir();
    const written = new Set();
    for (const { dir, names } of groups.values()) {
      if (path.basename(dir).toLowerCase() !== path.basename(paths.tempDirFor('x')).toLowerCase()) continue;
      const ownerPath = path.join(dir, `rp4-owner-${this.instanceId}.json`);
      const tmpPath = `${ownerPath}.${crypto.randomUUID()}.tmp`;
      const body = JSON.stringify({
        version: 1,
        instanceId: this.instanceId,
        pid: process.pid,
        updatedAt: new Date().toISOString(),
        names: [...names]
      });
      try {
        await fs.writeFile(tmpPath, body, { encoding: 'utf8', flag: 'wx' });
        await retryTransient(() => fs.rename(tmpPath, ownerPath));
        written.add(ownerPath);
      } catch {
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        // Keep the previous owner file, if any; it still protects the older names.
        if (this.ownerFiles.has(ownerPath)) written.add(ownerPath);
      }
    }
    for (const stale of this.ownerFiles) {
      if (!written.has(stale)) await fs.rm(stale, { force: true }).catch(() => {});
    }
    this.ownerFiles = written;
    if (!groups.size && this.ownerTimer) {
      clearInterval(this.ownerTimer);
      this.ownerTimer = null;
    }
  }

  async stopOwnerHeartbeat() {
    if (this.ownerTimer) clearInterval(this.ownerTimer);
    this.ownerTimer = null;
    await this.ownerChain.catch(() => {});
    for (const ownerPath of this.ownerFiles) await fs.rm(ownerPath, { force: true }).catch(() => {});
    this.ownerFiles = new Set();
  }

  /**
   * Reads other instances' owner files in the temp dir. Names a live owner lists are
   * protected; names a dead owner listed are known orphans that need no age wait.
   */
  async readTempOwnership(tempDir, entries) {
    const protectedNames = new Set();
    const orphanNames = new Set();
    const deadOwners = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(tempDir, entry.name);
      if (OWNER_TMP_PATTERN.test(entry.name)) {
        const stats = await statFile(fullPath);
        if (stats && Date.now() - stats.mtimeMs > OWNER_STALE_MS) {
          await fs.rm(fullPath, { force: true }).catch(() => {});
        }
        continue;
      }
      const match = OWNER_FILE_PATTERN.exec(entry.name);
      if (!match || match[1].toLowerCase() === this.instanceId.toLowerCase()) continue;
      let data;
      let stats;
      try {
        stats = await statFile(fullPath);
        const opened = await openOwnedRegularFile(tempDir, fullPath, 'r');
        try {
          if (opened.stats.size > BigInt(MAX_OWNER_FILE_BYTES)) continue;
          data = JSON.parse(await opened.handle.readFile('utf8'));
        } finally {
          await opened.handle.close().catch(() => {});
        }
      } catch {
        // Unreadable: treat its files like any unlisted file (age rule only).
        continue;
      }
      if (!stats || !data || typeof data !== 'object') continue;
      const names = (Array.isArray(data.names) ? data.names : [])
        .filter((name) => typeof name === 'string' && name.startsWith('rp4-')
          && path.basename(name) === name)
        .slice(0, 10000)
        .map((name) => name.toLowerCase());
      const fresh = Date.now() - stats.mtimeMs < OWNER_STALE_MS;
      const alive = fresh && processAlive(data.pid);
      for (const name of names) (alive ? protectedNames : orphanNames).add(name);
      if (!alive) deadOwners.push({ filePath: fullPath, names });
    }
    for (const name of protectedNames) orphanNames.delete(name);
    return { protectedNames, orphanNames, deadOwners };
  }

  sessionTempPaths(session) {
    if (!session) return [];
    return [
      session.tempPath,
      ...(Array.isArray(session.segmentPaths) ? session.segmentPaths : []),
      ...(session.pendingTempPaths ? [...session.pendingTempPaths] : []),
      ...(session.cleanupTempPaths ? [...session.cleanupTempPaths] : []),
      session.rawPath,
      session.audioPath,
      session.manifestPath,
      session.finalizingPath
    ].filter((filePath) => typeof filePath === 'string' && filePath.length > 0);
  }

  activeTempPaths() {
    const active = new Set();
    const add = (filePath) => active.add(canonicalPathKey(filePath));
    for (const session of this.sessions.values()) {
      for (const filePath of this.sessionTempPaths(session)) add(filePath);
    }
    for (const session of this.losslessSessions.values()) {
      for (const filePath of this.sessionTempPaths(session)) add(filePath);
    }
    for (const entry of this.finalizing.values()) {
      for (const filePath of entry.paths || []) add(filePath);
    }
    return active;
  }

  isActiveTempPath(filePath) {
    return this.activeTempPaths().has(canonicalPathKey(filePath));
  }

  addFinalizingPath(sessionId, filePath) {
    const entry = this.finalizing.get(sessionId);
    if (entry && typeof filePath === 'string') entry.paths.add(filePath);
  }

  async recoverAtStartup() {
    if (this.startupRecoveryPromise) return this.startupRecoveryPromise;
    this.startupRecoveryPromise = this.runFileMutation(async () => {
      this.startupRecoveryActive = true;
      try {
        const sweep = await this.sweepTempDir({
          maxAgeMs: STARTUP_RECOVERY_MIN_AGE_MS,
          _exclusive: true
        });
        const reconciliation = await this.reconcileRecordingsDir({ _exclusive: true });
        return { sweep, reconciliation };
      } finally {
        this.startupRecoveryActive = false;
        await this.recoveryBypassChain.catch(() => {});
      }
    });
    return this.startupRecoveryPromise;
  }

  indexFile() {
    return path.join(paths.configDir(), INDEX_FILE_NAME);
  }

  /**
   * Recording metadata used to live only in memory, so durations and resolutions
   * vanished on restart and every past file showed 00:00:00. It is now persisted to a
   * single index file rather than a sidecar per recording.
   */
  async loadIndex() {
    let text;
    let tooLarge;
    let handle = null;
    try {
      handle = await fs.open(this.indexFile(), 'r');
      const stats = await handle.stat();
      tooLarge = stats.size > MAX_INDEX_BYTES;
      if (!tooLarge) text = await handle.readFile('utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { recovered: false, backupPath: null };
      throw error;
    } finally {
      await handle?.close().catch(() => {});
    }

    try {
      if (tooLarge) throw new SyntaxError('녹화 인덱스 크기가 허용 범위를 초과했습니다.');
      const raw = JSON.parse(text);
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) {
        throw new SyntaxError('녹화 인덱스 형식이 올바르지 않습니다.');
      }
      for (const entry of raw.entries) {
        if (entry && typeof entry.filePath === 'string' && entry.filePath.length <= 32768
          && entry.meta && typeof entry.meta === 'object' && !Array.isArray(entry.meta)) {
          this.metadata.set(entry.filePath, entry.meta);
        }
      }
      return { recovered: false, backupPath: null };
    } catch {
      const source = this.indexFile();
      const backup = path.join(
        path.dirname(source),
        `recordings-index.corrupt-${timestamp().replace('_', '-')}.json`
      );
      try {
        await this.moveFile(source, backup);
        return { recovered: true, backupPath: backup };
      } catch {
        return { recovered: true, backupPath: null };
      }
    }
  }

  saveIndex() {
    const run = async () => {
      const entries = [...this.metadata.entries()]
        .map(([filePath, meta]) => ({ filePath, meta }));
      const target = this.indexFile();
      await fs.mkdir(path.dirname(target), { recursive: true });
      const payload = { version: 2, entries };
      if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_INDEX_BYTES) {
        throw codedError('METADATA_INDEX_TOO_LARGE', '녹화 인덱스가 안전한 저장 크기를 초과했습니다.');
      }
      await writeJsonAtomic(target, payload);
      this.indexDirty = false;
    };

    this.indexDirty = true;
    this.indexChain = this.indexChain.then(run, run);
    return this.indexChain;
  }

  async setMetadata(filePath, meta) {
    const identity = await fileIdentity(filePath);
    this.metadata.set(filePath, {
      ...meta,
      ...(identity ? { fileIdentity: identity } : {})
    });
    let persisted = true;
    try {
      await this.saveIndex();
    } catch (error) {
      persisted = false;
      this.indexDirty = true;
      this.emit('app:notice', {
        level: 'warn',
        messageKey: 'metadataSaveRetry',
        params: { error: error?.message || String(error) }
      });
    }
    this.emit('recordings:changed', { filePath });
    return persisted;
  }

  async metadataForFile(filePath) {
    const meta = this.metadata.get(filePath);
    if (!meta || typeof meta !== 'object') return { meta: {}, changed: false };
    const expected = normalizeStagedIdentity(meta.fileIdentity);
    if (expected) {
      // Without a file ID (some FAT, exFAT or network volumes) the check hashes the whole
      // file. Remember a match by size and modification time so listing the folder does
      // not re-read every recording each time.
      const cacheKey = expected.sha256 ? `${canonicalPathKey(filePath)}\0${expected.sha256}` : null;
      const stats = cacheKey ? await statFile(filePath) : null;
      const cached = cacheKey ? this.contentMatchCache.get(cacheKey) : null;
      if (cached && stats?.isFile() && cached.size === Number(stats.size)
        && cached.mtimeMs === stats.mtimeMs) {
        return { meta, changed: false };
      }
      if (await fileMatchesIdentity(filePath, expected)) {
        if (cacheKey && stats?.isFile()) {
          this.contentMatchCache.set(cacheKey, { size: Number(stats.size), mtimeMs: stats.mtimeMs });
        }
        return { meta, changed: false };
      }
      if (cacheKey) this.contentMatchCache.delete(cacheKey);
      this.metadata.delete(filePath);
      return { meta: {}, changed: true };
    }

    // Versions before 0.2.24 did not save a file identity.  A same-name file with the
    // same byte count is not proof that it is still the RP4 recording, so never upgrade
    // it into a deletable/optimizable file merely because it happens to be present now.
    // Keep its descriptive metadata for the list, but make it explicitly read-only.
    if (meta.ownership === 'legacy-unverified') return { meta, changed: false };
    const legacy = { ...meta, ownership: 'legacy-unverified' };
    this.metadata.set(filePath, legacy);
    return { meta: legacy, changed: true };
  }

  async describeArtifactSource(tempDir, filePath, { optional = false } = {}) {
    // `settings.tempDir` can use an 8.3/alias spelling while `ensureOwnedTempDir()` returns
    // the canonical Windows path. Validate the resolved file instead of rejecting a safe
    // direct child merely because the two equivalent parent strings differ.
    const owned = await openOwnedRegularFile(tempDir, filePath, 'r', { optional });
    if (!owned) return null;
    try {
      const identity = await fileIdentity(owned.filePath);
      if (!identity) throw new Error('커밋할 임시 파일의 정체성을 확인할 수 없습니다.');
      return { name: path.basename(owned.filePath), identity };
    } finally {
      await owned.handle.close().catch(() => {});
    }
  }

  async artifactSourceMatches(tempDir, source) {
    const filePath = artifactSourcePath(tempDir, source);
    if (!filePath || !isDirectChildPath(tempDir, filePath)) return false;
    const details = await fs.lstat(filePath).catch(() => null);
    if (!details?.isFile() || details.isSymbolicLink()) return false;
    return source.contentIdentity
      ? fileMatchesContentIdentity(filePath, source.contentIdentity)
      : fileMatchesIdentity(filePath, source.identity);
  }

  async artifactTargetMatches(filePath, source) {
    return source.contentIdentity
      ? fileMatchesContentIdentity(filePath, source.contentIdentity)
      : fileMatchesIdentity(filePath, source.identity);
  }

  async cleanupArtifactSources(tempDir, sources) {
    let pending = false;
    for (const source of sources) {
      const filePath = artifactSourcePath(tempDir, source);
      if (!filePath || !(await this.artifactSourceMatches(tempDir, source))) continue;
      await fs.rm(filePath, { force: true }).catch(() => {});
      if (await this.artifactSourceMatches(tempDir, source)) pending = true;
    }
    return !pending;
  }

  async commitArtifactToUnique({
    sourcePath,
    recordingsDir,
    baseName,
    extension,
    cleanupPaths = [],
    meta = null,
    durationMs = 0
  }) {
    const normalizedExtension = String(extension || '').replace(/^\./, '').toLowerCase();
    if (!/^(mp4|webm|mkv|avi)$/.test(normalizedExtension)) {
      throw new Error('커밋할 녹화 파일 형식이 올바르지 않습니다.');
    }
    const tempDir = await paths.ensureOwnedTempDir(recordingsDir);
    const source = await this.describeArtifactSource(tempDir, sourcePath);
    const cleanupSources = [];
    const knownSourceNames = new Set([source.name.toLowerCase()]);
    for (const candidate of cleanupPaths) {
      if (typeof candidate !== 'string' || !candidate) continue;
      const extra = await this.describeArtifactSource(tempDir, candidate, { optional: true });
      if (!extra || knownSourceNames.has(extra.name.toLowerCase())) continue;
      knownSourceNames.add(extra.name.toLowerCase());
      cleanupSources.push(extra);
    }

    const journalPath = path.join(tempDir, `rp4-${crypto.randomUUID()}.commit.json`);
    let journal = {
      version: 1,
      state: 'ready-to-commit',
      targetName: path.basename(numberedPath(recordingsDir, baseName, normalizedExtension, 0)),
      baseName,
      extension: normalizedExtension,
      source,
      cleanupSources,
      ...(meta && typeof meta === 'object' ? { meta: normalizeRecordingMeta(meta) } : {}),
      durationMs: boundedDurationMs(durationMs)
    };
    const persist = async () => writeJsonAtomic(journalPath, journal);

    for (let attempt = 0; attempt < 500; attempt += 1) {
      const target = numberedPath(recordingsDir, baseName, normalizedExtension, attempt);
      journal = { ...journal, targetName: path.basename(target), state: 'ready-to-commit' };
      await persist();
      let committed;
      try {
        committed = await commitFileNoClobber(sourcePath, target, {
          onCopyPrepared: async (contentIdentityValue) => {
            journal = {
              ...journal,
              source: { ...journal.source, contentIdentity: contentIdentityValue }
            };
            await persist();
          }
        });
      } catch (error) {
        if (error?.code === 'EEXIST') continue;
        throw error;
      }
      if (!(await this.artifactTargetMatches(committed.target, journal.source))) {
        throw codedError('COMMIT_IDENTITY_MISMATCH', '커밋된 녹화 파일의 정체성을 확인할 수 없습니다.');
      }

      // The target is now durable.  Cleanup is a separate transaction phase: a locked
      // temp file must never turn a successful clip conversion into an "original" save.
      journal = { ...journal, state: 'cleanup-pending' };
      await persist().catch(() => {});
      const cleanupComplete = await this.cleanupArtifactSources(tempDir, [journal.source, ...journal.cleanupSources]);
      // Keep the journal until the metadata index is durable. A crash after publishing the
      // user-visible file must not turn an RP4 recording into an unmanaged external file.
      return {
        target: committed.target,
        cleanupPending: !cleanupComplete,
        journalPath
      };
    }
    throw new Error('고유한 녹화 파일 이름을 확보하지 못했습니다.');
  }

  async recoverArtifactCommitJournals(tempDir, recordingsDir) {
    const pendingPaths = new Set();
    const recovered = [];
    const failed = [];
    const entries = await fs.readdir(tempDir, { withFileTypes: true }).catch(() => []);

    for (const entry of entries) {
      if (!entry.isFile() || !ARTIFACT_COMMIT_JOURNAL_PATTERN.test(entry.name)) continue;
      const journalPath = path.join(tempDir, entry.name);
      const details = await fs.lstat(journalPath).catch(() => null);
      if (!details?.isFile() || details.isSymbolicLink()
        || details.size > MAX_ARTIFACT_COMMIT_JOURNAL_BYTES) {
        failed.push({ filePath: journalPath, error: '커밋 복구 정보 형식이 올바르지 않습니다.' });
        continue;
      }
      let journal;
      try {
        journal = normalizeArtifactJournal(JSON.parse(await fs.readFile(journalPath, 'utf8')));
      } catch {
        journal = null;
      }
      if (!journal) {
        failed.push({ filePath: journalPath, error: '커밋 복구 정보를 읽을 수 없습니다.' });
        continue;
      }

      const allSources = [journal.source, ...journal.cleanupSources];
      for (const source of allSources) {
        const sourcePath = artifactSourcePath(tempDir, source);
        if (sourcePath) pendingPaths.add(canonicalPathKey(sourcePath));
      }
      const persist = async () => writeJsonAtomic(journalPath, journal);
      let target = path.join(recordingsDir, journal.targetName);
      let committed = await this.artifactTargetMatches(target, journal.source);

      if (!committed) {
        const sourcePath = artifactSourcePath(tempDir, journal.source);
        if (!sourcePath || !(await this.artifactSourceMatches(tempDir, journal.source))) {
          failed.push({ filePath: journalPath, error: '커밋 대상 또는 임시 원본의 정체성을 확인할 수 없습니다.' });
          continue;
        }
        for (let attempt = 0; attempt < 500; attempt += 1) {
          target = attempt === 0 ? path.join(recordingsDir, journal.targetName)
            : numberedPath(recordingsDir, journal.baseName, journal.extension, attempt);
          journal = { ...journal, targetName: path.basename(target), state: 'ready-to-commit' };
          try {
            await persist();
            await commitFileNoClobber(sourcePath, target, {
              onCopyPrepared: async (contentIdentityValue) => {
                journal = {
                  ...journal,
                  source: { ...journal.source, contentIdentity: contentIdentityValue }
                };
                await persist();
              }
            });
            committed = await this.artifactTargetMatches(target, journal.source);
            if (committed) break;
          } catch (error) {
            if (error?.code !== 'EEXIST') {
              failed.push({ filePath: journalPath, error: error?.message || String(error) });
              break;
            }
          }
        }
      }

      if (!committed) {
        failed.push({ filePath: journalPath, error: '커밋된 녹화 파일의 정체성을 확인할 수 없습니다.' });
        continue;
      }

      journal = { ...journal, state: 'cleanup-pending' };
      await persist().catch(() => {});
      const cleanupComplete = await this.cleanupArtifactSources(tempDir, [journal.source, ...journal.cleanupSources]);
      if (!cleanupComplete) {
        await persist().catch(() => {});
        failed.push({ filePath: journalPath, error: '커밋된 원본 정리는 다음 실행에서 다시 시도합니다.' });
        continue;
      }
      let metadataPersisted = this.metadata.has(target) && !this.indexDirty;
      if (!metadataPersisted) {
        const existingMeta = this.metadata.get(target);
        if (existingMeta) {
          metadataPersisted = await this.setMetadata(target, existingMeta);
        } else {
          const stats = await statFile(target);
          metadataPersisted = await this.setMetadata(target, {
            ...normalizeRecordingMeta(journal.meta),
            format: journal.extension,
            status: 'complete',
            partial: false,
            outcome: 'recovered-committed',
            recovered: true,
            durationMs: boundedDurationMs(journal.durationMs),
            bytes: stats?.size || 0
          });
        }
      }
      if (!metadataPersisted) {
        failed.push({ filePath: journalPath, error: '녹화 메타데이터 저장을 다음 실행에서 다시 시도합니다.' });
        continue;
      }
      await fs.rm(journalPath, { force: true }).catch(() => {});
      for (const source of allSources) {
        const sourcePath = artifactSourcePath(tempDir, source);
        if (sourcePath) pendingPaths.delete(canonicalPathKey(sourcePath));
      }
      recovered.push(target);
    }
    return { pendingPaths, recovered, failed };
  }

  async flushIndex() {
    await this.indexChain.catch(() => {});
    if (this.indexDirty) await this.saveIndex();
  }

  /**
   * Recovers app-owned leftovers from the marked temporary directory. A crash or a force-quit used to
   * strand partial files there forever, invisible to the user.
   */
  async sweepTempDir({ maxAgeMs = 0, _exclusive = false } = {}) {
    if (!_exclusive) {
      return this.runFileMutation(() => this.sweepTempDir({ maxAgeMs, _exclusive: true }));
    }
    if (this.recovering) return { removed: 0, recovered: [], failed: [] };
    this.recovering = true;
    // A settings change is blocked while recovery is active. Keep the same directory
    // snapshot for every recovery action even if an external caller updates settings.
    const recordingsDir = this.settings.recordingsDir;
    try {
      let tempDir;
      try {
        tempDir = await paths.ensureOwnedTempDir(recordingsDir);
      } catch (error) {
        return {
          removed: 0,
          recovered: [],
          failed: [{ filePath: paths.tempDirFor(recordingsDir), error: error.message }]
        };
      }
      let artifactRecovery = { pendingPaths: new Set(), recovered: [], failed: [] };
      try {
        artifactRecovery = await this.recoverArtifactCommitJournals(tempDir, recordingsDir);
      } catch (error) {
        artifactRecovery.failed.push({
          filePath: tempDir,
          error: `커밋 복구를 완료하지 못했습니다. ${error?.message || error}`
        });
      }
      let entries;
      try {
        entries = await fs.readdir(tempDir, { withFileTypes: true });
      } catch {
        return { removed: 0, recovered: [], failed: [] };
      }

    const recovered = [...artifactRecovery.recovered];
    const failed = [...artifactRecovery.failed];
    let removed = 0;
    const ownership = await this.readTempOwnership(tempDir, entries);
    const ownedElsewhere = (filePath) => ownership.protectedNames.has(path.basename(filePath).toLowerCase());
    const tooYoung = (filePath, stats) => !ownership.orphanNames.has(path.basename(filePath).toLowerCase())
      && maxAgeMs > 0 && Date.now() - stats.mtimeMs < maxAgeMs;

    // Clip concatenation writes a small FFmpeg list file beside its output and removes
    // it when FFmpeg ends. A crash in between leaves the list behind; it holds only the
    // segment paths and is never needed again.
    for (const entry of entries) {
      if (!entry.isFile() || !CONCAT_LIST_PATTERN.test(entry.name)) continue;
      const fullPath = path.join(tempDir, entry.name);
      const outputPath = fullPath.replace(/\.concat-[0-9a-f-]{36}\.txt$/i, '');
      if (this.isActiveTempPath(outputPath) || ownedElsewhere(outputPath) || ownedElsewhere(fullPath)) continue;
      const stats = await statFile(fullPath);
      if (!stats || tooYoung(fullPath, stats)) continue;
      try {
        await fs.rm(fullPath, { force: true });
        removed += 1;
      } catch {
        // Harmless leftover; the next startup tries again.
      }
    }

    // A crash can leave FFmpeg's same-volume staging AVI behind. If its raw manifest
    // still exists, the lossless recovery pass below rebuilds it deterministically.
    // Without a manifest, expose the artifact only with an explicit verification state.
    for (const entry of entries) {
      const match = LOSSLESS_FINALIZING_PATTERN.exec(entry.name);
      if (!match || !entry.isFile()) continue;
      const fullPath = path.join(tempDir, entry.name);
      if (artifactRecovery.pendingPaths.has(canonicalPathKey(fullPath))) continue;
      if (this.isActiveTempPath(fullPath) || ownedElsewhere(fullPath)) continue;
      const manifestPath = path.join(tempDir, `rp4-${match[1]}.lossless.json`);
      if (await paths.pathExists(manifestPath)) continue;

      const stats = await statFile(fullPath);
      if (!stats || tooYoung(fullPath, stats)) continue;
      let validationFailure = null;
      try {
        await ffmpeg.validateMedia(fullPath);
      } catch (error) {
        validationFailure = error?.message || String(error);
      }
      const partial = Boolean(validationFailure);
      const baseName = `${timestamp()}_recovered_lossless${partial ? '_partial' : '_unverified'}_${match[1].slice(0, 8)}`;
      try {
        const target = await commitStagedFileToUnique(fullPath, recordingsDir, baseName, 'avi');
        const recoveredStats = await statFile(target);
        await this.setMetadata(target, {
          status: partial ? 'partial' : 'unverified',
          partial,
          outcome: partial ? 'recovered-partial' : 'recovered-unverified',
          recovered: true,
          failureReason: partial
            ? `중단된 AVI를 완전히 검증하지 못했습니다. ${validationFailure}`.slice(0, 500)
            : '최종화 중단 파일을 복구했지만 원본 프레임 수와 길이는 확인할 수 없습니다.',
          recoveredAt: new Date().toISOString(),
          bytes: recoveredStats?.size || stats.size
        });
        recovered.push(target);
      } catch (error) {
        failed.push({ filePath: fullPath, error: error?.message || String(error) });
      }
    }

    for (const entry of entries) {
      const normalMatch = TEMP_RECORDING_PATTERN.exec(entry.name);
      const repairMatch = TEMP_REPAIR_PATTERN.exec(entry.name);
      if ((!normalMatch && !repairMatch) || !entry.isFile()) continue;
      const fullPath = path.join(tempDir, entry.name);
      if (artifactRecovery.pendingPaths.has(canonicalPathKey(fullPath))) continue;
      if (this.isActiveTempPath(fullPath) || ownedElsewhere(fullPath)) continue;
      const isRepair = Boolean(repairMatch);
      const sessionUuid = normalMatch?.[1] || repairMatch[1];
      const extension = (normalMatch?.[2] || repairMatch[4]).toLowerCase();
      if (isRepair) {
        const original = path.join(tempDir, `rp4-${repairMatch[1]}.part.${repairMatch[2].toLowerCase()}`);
        // Prefer the original staging file if it survived as well. Recovering both would
        // create duplicate recordings; the repair remains available if the original later
        // proves unusable.
        if (await paths.pathExists(original)) continue;
      }

      const itemStats = await fs.lstat(fullPath).catch(() => null);
      if (!itemStats?.isFile() || itemStats.isSymbolicLink()) continue;

      const stats = await statFile(fullPath);
      if (!stats) continue;
      if (tooYoung(fullPath, stats)) continue;

      // Anything with real content is salvaged into the recordings folder instead of
      // being deleted, so an interrupted take is never silently thrown away.
      if (stats.size > MIN_RECOVERABLE_RECORDING_BYTES) {
        const repairPath = isRepair ? null : `${fullPath}.repair-${crypto.randomUUID()}.${extension}`;
        let recoveredSource = fullPath;
        let repaired = false;
        let validationFailure = null;
        try {
          await ffmpeg.validateMedia(fullPath);
        } catch (error) {
          validationFailure = error?.message || String(error);
          if (!isRepair) {
            try {
              await ffmpeg.remux(fullPath, repairPath, {
                jobId: `recover:${sessionUuid}`
              });
              await ffmpeg.validateMedia(repairPath);
              recoveredSource = repairPath;
              repaired = true;
              validationFailure = null;
            } catch (repairError) {
              validationFailure = repairError?.message || validationFailure || String(repairError);
              await fs.rm(repairPath, { force: true }).catch(() => {});
            }
          }
        }

        const partial = Boolean(validationFailure);
        const baseName = `${timestamp()}_recovered${partial ? '_partial' : ''}_${sessionUuid.slice(0, 8)}`;
        try {
          const target = await commitStagedFileToUnique(
            recoveredSource,
            recordingsDir,
            baseName,
            extension
          );
          if (recoveredSource !== fullPath) {
            await fs.rm(fullPath, { force: true }).catch(() => {});
          }
          const recoveredStats = await statFile(target);
          await this.setMetadata(target, {
            status: partial ? 'partial' : 'complete',
            partial,
            outcome: partial ? 'recovered-partial' : 'recovered',
            recovered: true,
            repaired,
            failureReason: partial
              ? `비정상 종료 파일을 완전히 검증하거나 복구하지 못했습니다. ${validationFailure}`.slice(0, 500)
              : null,
            recoveredAt: new Date().toISOString(),
            bytes: recoveredStats?.size || stats.size
          });
          recovered.push(target);
          continue;
        } catch (error) {
          if (repairPath) await fs.rm(repairPath, { force: true }).catch(() => {});
          failed.push({ filePath: fullPath, error: error?.message || String(error) });
          continue;
        }
      }

      try {
        await retryTransient(() => fs.rm(fullPath, { force: true }));
        removed += 1;
      } catch (error) {
        // A locked leftover must not stop the app from starting.
        failed.push({ filePath: fullPath, error: error?.message || String(error) });
      }
    }

    for (const entry of entries) {
      const match = /^rp4-([0-9a-f-]{36})\.lossless\.json$/i.exec(entry.name);
      if (!match || !entry.isFile()) continue;
      const manifestPath = path.join(tempDir, entry.name);
      if (this.isActiveTempPath(manifestPath) || ownedElsewhere(manifestPath)) continue;
      const rawPath = path.join(tempDir, `rp4-${match[1]}.lossless.raw`);
      const audioPath = path.join(tempDir, `rp4-${match[1]}.lossless.pcm`);
      try {
        const manifestFile = await openOwnedRegularFile(tempDir, manifestPath, 'r');
        let manifestText;
        try {
          if (manifestFile.stats.size > 64 * 1024) {
            throw new Error('무압축 복구 정보 크기가 올바르지 않습니다.');
          }
          manifestText = await manifestFile.handle.readFile('utf8');
        } finally {
          await manifestFile.handle.close().catch(() => {});
        }
        let manifest = JSON.parse(manifestText);
        const committedName = typeof manifest.targetName === 'string'
          && path.basename(manifest.targetName) === manifest.targetName
          && RECORDING_EXTENSIONS.test(manifest.targetName)
          ? manifest.targetName
          : null;
        if (manifest.state === 'ready-to-commit' && committedName
          && path.extname(committedName).toLowerCase() === '.avi') {
          let committedTarget = path.join(recordingsDir, committedName);
          const finalizingPath = path.join(tempDir, `rp4-${match[1]}.lossless-finalizing.avi`);
          let stagedIdentity = normalizeStagedIdentity(manifest.stagedIdentity);
          let stagedContentIdentity = normalizeContentIdentity(manifest.stagedContentIdentity);
          let committed = stagedContentIdentity
            ? await fileMatchesContentIdentity(committedTarget, stagedContentIdentity)
            : stagedIdentity
              ? await fileMatchesIdentity(committedTarget, stagedIdentity)
            : false;
          if (!committed && await paths.pathExists(finalizingPath)) {
            await ffmpeg.validateMedia(finalizingPath, {
              expectedDurationMs: boundedDurationMs(manifest.durationMs),
              expectedFrames: Number(manifest.frameCount) || undefined
            });
            stagedIdentity = await fileIdentity(finalizingPath);
            stagedContentIdentity = contentIdentityFromFileIdentity(stagedIdentity);
            if (!stagedIdentity) {
              throw new Error('무압축 최종화 파일의 정체성을 확인할 수 없습니다.');
            }
            const extension = path.extname(committedName).slice(1).toLowerCase();
            const baseName = path.basename(committedName, path.extname(committedName));
            // If the intended name already belongs to a different file, preserve both
            // copies by recording a numbered target in the journal before the exclusive
            // commit. A crash still leaves enough evidence to finish safely on restart.
            const firstAttempt = await paths.pathExists(committedTarget) ? 1 : 0;
            for (let attempt = firstAttempt; attempt < 500; attempt += 1) {
              const target = numberedPath(recordingsDir, baseName, extension, attempt);
              const journal = {
                ...manifest,
                version: 3,
                state: 'ready-to-commit',
                targetName: path.basename(target),
                stagedIdentity,
                stagedContentIdentity
              };
              await writeJsonAtomic(manifestPath, journal);
              try {
                await commitFileNoClobber(finalizingPath, target, {
                  onCopyPrepared: async (copiedContentIdentity) => {
                    stagedContentIdentity = copiedContentIdentity;
                    journal.stagedContentIdentity = copiedContentIdentity;
                    await writeJsonAtomic(manifestPath, journal);
                  }
                });
                committedTarget = target;
                manifest = journal;
                committed = true;
                break;
              } catch (error) {
                if (error?.code !== 'EEXIST' || attempt === 499) throw error;
              }
            }
          }
          if (committed) {
            const matchesCommittedTarget = stagedContentIdentity
              ? await fileMatchesContentIdentity(committedTarget, stagedContentIdentity)
              : await fileMatchesIdentity(committedTarget, stagedIdentity);
            if (!matchesCommittedTarget) {
              failed.push({
                filePath: committedTarget,
                error: '무압축 최종화 대상의 정체성이 일치하지 않아 원본을 보존했습니다.'
              });
              continue;
            }
            await ffmpeg.validateMedia(committedTarget, {
              expectedDurationMs: boundedDurationMs(manifest.durationMs),
              expectedFrames: Number(manifest.frameCount) || undefined
            });
            const stillMatchesCommittedTarget = stagedContentIdentity
              ? await fileMatchesContentIdentity(committedTarget, stagedContentIdentity)
              : await fileMatchesIdentity(committedTarget, stagedIdentity);
            if (!stillMatchesCommittedTarget) {
              failed.push({
                filePath: committedTarget,
                error: '검증 중 대상이 바뀌어 무압축 원본을 보존했습니다.'
              });
              continue;
            }
            const committedStats = await statFile(committedTarget);
            let metadataPersisted = this.metadata.has(committedTarget) && !this.indexDirty;
            if (!metadataPersisted) {
              const existingMeta = this.metadata.get(committedTarget);
              metadataPersisted = await this.setMetadata(committedTarget, existingMeta || {
                ...normalizeRecordingMeta(manifest.meta),
                format: 'avi',
                lossless: true,
                status: 'complete',
                outcome: 'recovered-committed',
                recovered: true,
                durationMs: boundedDurationMs(manifest.durationMs),
                capturedFrames: Number(manifest.frameCount) || 0,
                bytes: committedStats?.size || 0
              });
            }
            if (!metadataPersisted) {
              failed.push({
                filePath: manifestPath,
                error: '무압축 녹화 메타데이터 저장을 다음 실행에서 다시 시도합니다.'
              });
              continue;
            }
            const cleanup = await Promise.allSettled([
              fs.rm(rawPath, { force: true }),
              fs.rm(audioPath, { force: true })
            ]);
            if (cleanup.every((result) => result.status === 'fulfilled')) {
              await fs.rm(manifestPath, { force: true });
            } else {
              failed.push({
                filePath: manifestPath,
                error: '커밋된 무압축 원본 정리는 다음 실행에서 다시 시도합니다.'
              });
            }
            recovered.push(committedTarget);
            continue;
          }
        }
        const width = boundedNumber(manifest.width, 2, 7680, { integer: true });
        const height = boundedNumber(manifest.height, 2, 4320, { integer: true });
        const fps = boundedNumber(manifest.fps, 1, 240) || 60;
        const audioSampleRate = boundedNumber(manifest.audioSampleRate, 8000, 192000, {
          integer: true
        }) || 48000;
        const audioChannels = boundedNumber(manifest.audioChannels, 1, 8, { integer: true }) || 2;
        const frameBytes = Number(width) * Number(height) * 4;
        const { frameCount, audioBytes } = await (async () => {
          let rawFile = null;
          let audioFile = null;
          try {
            rawFile = await openOwnedRegularFile(tempDir, rawPath, 'r+');
            audioFile = await openOwnedRegularFile(tempDir, audioPath, 'r', { optional: true });
            const completeFrames = Math.floor(Number(rawFile.stats.size || 0) / frameBytes);
            if (!width || !height || width % 2 || height % 2
              || frameBytes <= 0 || frameBytes > MAX_LOSSLESS_FRAME_BYTES
              || completeFrames < 1) {
              throw new Error('복구할 수 있는 완전한 무압축 프레임이 없습니다.');
            }
            // Truncate the already-validated descriptor, not a path that could be swapped.
            await rawFile.handle.truncate(completeFrames * frameBytes);
            return { frameCount: completeFrames, audioBytes: audioFile?.stats.size || 0 };
          } finally {
            await rawFile?.handle.close().catch(() => {});
            await audioFile?.handle.close().catch(() => {});
          }
        })();
        const recoverySession = {
          sessionId: match[1],
          recordingsDir,
          baseName: `${timestamp()}_recovered_lossless_${match[1].slice(0, 8)}`,
          rawPath,
          audioPath,
          manifestPath,
          manifest,
          finalizingPath: path.join(tempDir, `rp4-${match[1]}.lossless-finalizing.avi`),
          width,
          height,
          fps,
          audioSampleRate,
          audioChannels,
          frameBytes,
          frameCount,
          firstFrameTimestampUs: null,
          lastFrameTimestampUs: null,
          rawBytes: frameCount * frameBytes,
          audioBytes,
          rawWriteChain: Promise.resolve(),
          audioWriteChain: Promise.resolve(),
          handlesClosed: true,
          startedAtMs: Date.now() - frameCount / fps * 1000,
          failed: null,
          meta: {
            ...normalizeRecordingMeta(manifest.meta),
            modeLabel: '복구된 무압축 녹화',
            format: 'avi',
            recordedCodec: 'rawvideo',
            lossless: true,
            recovered: true
          }
        };
        const saved = await this.finishLosslessSession(recoverySession, {
          durationMs: Math.round(frameCount / fps * 1000),
          failureReason: '비정상 종료 후 완전한 원본 프레임을 무압축 AVI로 복구했습니다.'
        });
        if (saved?.filePath) recovered.push(saved.filePath);
      } catch (error) {
        failed.push({ filePath: rawPath, error: error?.message || String(error) });
      }
    }

    // Old builds could create raw/PCM files before their recovery manifest. Preserve
    // strict app-named orphans in quarantine instead of silently deleting user data.
    const orphanIds = new Set(entries.map((entry) => {
      const match = new RegExp(`^rp4-(${UUID_PATTERN})\\.lossless\\.(?:raw|pcm)$`, 'i').exec(entry.name);
      return match?.[1] || null;
    }).filter(Boolean));
    for (const orphanId of orphanIds) {
      const orphanManifest = path.join(tempDir, `rp4-${orphanId}.lossless.json`);
      if (await paths.pathExists(orphanManifest)) continue;
      const candidates = ['raw', 'pcm'].map((extension) => (
        path.join(tempDir, `rp4-${orphanId}.lossless.${extension}`)
      ));
      const existing = [];
      for (const candidate of candidates) {
        const stats = await statFile(candidate);
        if (stats && !ownedElsewhere(candidate) && !tooYoung(candidate, stats)) existing.push(candidate);
      }
      if (!existing.length) continue;
      const quarantine = path.join(tempDir, 'recovery-quarantine');
      try {
        await fs.mkdir(quarantine, { recursive: true });
      } catch (error) {
        failed.push({ filePath: quarantine, error: error?.message || String(error) });
        continue;
      }
      for (const candidate of existing) {
        const target = path.join(quarantine, path.basename(candidate));
        await this.moveFile(candidate, target).catch((error) => {
          failed.push({ filePath: candidate, error: error?.message || String(error) });
        });
      }
      failed.push({
        filePath: quarantine,
        error: '복구 정보가 없는 무압축 원본을 recovery-quarantine 폴더에 보존했습니다.'
      });
    }

      // A dead owner's file has done its job once nothing it listed is left.
      for (const owner of ownership.deadOwners) {
        const left = [];
        for (const name of owner.names) {
          if (await paths.pathExists(path.join(tempDir, name))) left.push(name);
        }
        if (!left.length) await fs.rm(owner.filePath, { force: true }).catch(() => {});
      }

      return { removed, recovered, failed };
    } finally {
      this.recovering = false;
    }
  }

  async start(meta = {}, { webContentsId } = {}) {
    const senderBusy = this.startingWebContentsIds.has(webContentsId)
      || [...this.sessions.values()].some((session) => session.webContentsId === webContentsId)
      || [...this.losslessSessions.values()].some((session) => session.webContentsId === webContentsId)
      || [...this.finalizing.values()].some((entry) => entry.webContentsId === webContentsId);
    if (webContentsId != null && senderBusy) {
      throw new Error('이 창에는 이미 활성 녹화 세션이 있습니다.');
    }
    if (webContentsId != null) this.startingWebContentsIds.add(webContentsId);
    try {
      return await this.runStartReservation(() => this.startReserved(meta, { webContentsId }));
    } finally {
      if (webContentsId != null) this.startingWebContentsIds.delete(webContentsId);
    }
  }

  async startReserved(meta = {}, { webContentsId } = {}) {
    await paths.ensureRecordingDirs(this.settings.recordingsDir);

    const recordingsDir = this.settings.recordingsDir;
    const available = await freeBytes(recordingsDir);
    if (available == null) {
      this.emit('app:notice', {
        level: 'warn',
        messageKey: 'diskSpaceUnknown'
      });
    } else if (available < MIN_FREE_BYTES_TO_START) {
      throw new Error('저장 공간이 부족합니다. 최소 512MB 이상의 여유 공간이 필요합니다.');
    }

    const safeMeta = normalizeRecordingMeta(meta);
    const targetFormat = safeMeta.format === 'webm' ? 'webm' : 'mp4';
    const recordedContainer = containerFromMimeType(safeMeta.mimeType);
    const recordedCodec = videoCodecFromMimeType(safeMeta.mimeType);
    const recordedAudioCodec = audioCodecFromMimeType(safeMeta.mimeType);
    const sessionId = crypto.randomUUID();
    const baseName = [
      timestamp(),
      sanitizeName(safeMeta.modeLabel || safeMeta.mode, 'recording'),
      sanitizeName(safeMeta.sourceName, 'source'),
      sessionId.slice(0, 8)
    ].join('_');

    const tempDir = await paths.ensureOwnedTempDir(recordingsDir);
    const tempPath = path.join(tempDir, `rp4-${sessionId}.part.${recordedContainer}`);
    const handle = await fs.open(tempPath, 'wx');

    this.sessions.set(sessionId, {
      sessionId,
      handle,
      webContentsId,
      recordingsDir,
      baseName,
      tempPath,
      targetFormat,
      recordedContainer,
      recordedCodec,
      recordedAudioCodec,
      forceRemux: safeMeta.clip === true,
      segmentedClip: safeMeta.clip === true && safeMeta.segmentedClip === true,
      segmentPaths: [tempPath],
      pendingTempPaths: new Set(),
      cleanupTempPaths: new Set(),
      currentSegmentIndex: 0,
      highestQueuedSegmentIndex: 0,
      handleClosed: false,
      bytes: 0,
      currentFileBytes: 0,
      ioFailed: false,
      queuedBytes: 0,
      writeChain: Promise.resolve(),
      acceptingWrites: true,
      startedAtMs: Date.now(),
      failed: null,
      diskCheckUnavailableWarned: available == null,
      meta: {
        ...safeMeta,
        targetFormat,
        recordedContainer,
        recordedCodec,
        recordedAudioCodec,
        startedAt: new Date().toISOString()
      }
    });

    this.touchOwnerHeartbeat();

    return {
      sessionId,
      maxQueuedBytes: this.maxSessionQueuedBytes,
      // The recording streams straight into its final container when the codec already
      // matches the target, which is what makes stopping instant.
      directToTarget: recordedContainer === targetFormat,
      recordedContainer,
      recordedCodec,
      recordedAudioCodec
    };
  }

  async startLossless(meta = {}, { webContentsId } = {}) {
    const senderBusy = this.startingWebContentsIds.has(webContentsId)
      || [...this.sessions.values()].some((session) => session.webContentsId === webContentsId)
      || [...this.losslessSessions.values()].some((session) => session.webContentsId === webContentsId)
      || [...this.finalizing.values()].some((entry) => entry.webContentsId === webContentsId);
    if (webContentsId != null && senderBusy) {
      throw new Error('이 창에는 이미 활성 녹화 세션이 있습니다.');
    }
    if (webContentsId != null) this.startingWebContentsIds.add(webContentsId);
    try {
      return await this.runStartReservation(() => this.startLosslessReserved(meta, { webContentsId }));
    } finally {
      if (webContentsId != null) this.startingWebContentsIds.delete(webContentsId);
    }
  }

  async startLosslessReserved(meta = {}, { webContentsId } = {}) {
    await paths.ensureRecordingDirs(this.settings.recordingsDir);
    const recordingsDir = this.settings.recordingsDir;
    const available = await freeBytes(recordingsDir);
    if (available == null) {
      this.emit('app:notice', {
        level: 'warn',
        messageKey: 'losslessDiskSpaceUnknown'
      });
    } else if (available < MIN_LOSSLESS_FREE_BYTES_TO_START) {
      throw codedError(
        'INSUFFICIENT_SPACE',
        '무압축 녹화에는 최소 2GB 이상의 여유 공간이 필요합니다.'
      );
    }

    const safeMeta = normalizeRecordingMeta({ ...meta, format: 'avi', lossless: true });
    const width = boundedNumber(safeMeta.width, 2, 7680, { integer: true });
    const height = boundedNumber(safeMeta.height, 2, 4320, { integer: true });
    const fps = boundedNumber(safeMeta.fps, 1, 240) || 60;
    const audioSampleRate = boundedNumber(safeMeta.audioSampleRate, 8000, 192000, {
      integer: true
    }) || 48000;
    const audioChannels = boundedNumber(safeMeta.audioChannels, 1, 8, { integer: true }) || 2;
    const frameBytes = Number(width) * Number(height) * 4;
    if (!width || !height || width % 2 || height % 2
      || frameBytes <= 0 || frameBytes > MAX_LOSSLESS_FRAME_BYTES) {
      throw codedError(
        'FRAME_TOO_LARGE',
        '원본 프레임이 192MiB 안전 한도를 초과해 무압축 녹화를 시작할 수 없습니다.'
      );
    }
    const maxInFlightFrames = Math.max(1, Math.min(
      3,
      Math.floor(MAX_LOSSLESS_IN_FLIGHT_BYTES / frameBytes)
    ));
    // Video and audio share one byte budget. The renderer may legitimately have
    // `maxInFlightFrames` frames plus its audio queue outstanding, so a budget of a
    // single frame failed 5K/6K sessions (3 x 56-155MiB frames > 128MiB) as soon as the
    // disk fell slightly behind, even though the renderer was within its own limits.
    const maxQueuedBytes = Math.max(
      this.maxSessionQueuedBytes,
      maxInFlightFrames * frameBytes + MAX_LOSSLESS_AUDIO_QUEUE_BYTES
    );

    const sessionId = crypto.randomUUID();
    const baseName = [
      timestamp(),
      sanitizeName(safeMeta.modeLabel || safeMeta.mode, 'lossless'),
      sanitizeName(safeMeta.sourceName, 'source'),
      sessionId.slice(0, 8)
    ].join('_');
    const tempDir = await paths.ensureOwnedTempDir(recordingsDir);
    const rawPath = path.join(tempDir, `rp4-${sessionId}.lossless.raw`);
    const audioPath = path.join(tempDir, `rp4-${sessionId}.lossless.pcm`);
    const manifestPath = path.join(tempDir, `rp4-${sessionId}.lossless.json`);
    const finalizingPath = path.join(tempDir, `rp4-${sessionId}.lossless-finalizing.avi`);
    let rawHandle = null;
    let audioHandle = null;
    const manifest = {
      version: 2,
      state: 'recording',
      sessionId,
      baseName,
      targetName: null,
      width,
      height,
      fps,
      audioSampleRate,
      audioChannels,
      startedAt: new Date().toISOString(),
      meta: safeMeta
    };
    try {
      // The journal is the recovery authority and must exist before raw data can.
      await writeJsonAtomic(manifestPath, manifest);
      rawHandle = await fs.open(rawPath, 'wx');
      audioHandle = await fs.open(audioPath, 'wx');
    } catch (error) {
      await rawHandle?.close().catch(() => {});
      await audioHandle?.close().catch(() => {});
      await Promise.allSettled([
        fs.rm(rawPath, { force: true }),
        fs.rm(audioPath, { force: true }),
        fs.rm(manifestPath, { force: true })
      ]);
      throw error;
    }

    this.losslessSessions.set(sessionId, {
      sessionId,
      webContentsId,
      recordingsDir,
      baseName,
      rawPath,
      audioPath,
      manifestPath,
      manifest,
      finalizingPath,
      rawHandle,
      audioHandle,
      width,
      height,
      fps,
      audioSampleRate,
      audioChannels,
      frameBytes,
      maxQueuedBytes,
      maxInFlightFrames,
      frameCount: 0,
      firstFrameTimestampUs: null,
      lastFrameTimestampUs: null,
      timeline: createLosslessTimeline(),
      rawBytes: 0,
      audioBytes: 0,
      queuedBytes: 0,
      rawWriteChain: Promise.resolve(),
      audioWriteChain: Promise.resolve(),
      acceptingWrites: true,
      handlesClosed: false,
      startedAtMs: Date.now(),
      failed: null,
      lastSpaceCheckBytes: 0,
      diskCheckUnavailableWarned: available == null,
      meta: {
        ...safeMeta,
        format: 'avi',
        recordedContainer: 'avi',
        recordedCodec: 'rawvideo',
        lossless: true,
        startedAt: new Date().toISOString()
      }
    });

    this.touchOwnerHeartbeat();

    return {
      sessionId,
      format: 'avi',
      recordedCodec: 'rawvideo',
      frameBytes,
      maxFrameBytes: MAX_LOSSLESS_FRAME_BYTES,
      maxInFlightFrames
    };
  }

  getOwnedLosslessSession(sessionId, webContentsId) {
    const session = this.losslessSessions.get(sessionId);
    if (!session) throw new Error('무압축 녹화 세션을 찾을 수 없습니다.');
    if (session.webContentsId != null && webContentsId != null
      && session.webContentsId !== webContentsId) {
      throw new Error('무압축 녹화 세션에 접근할 수 없습니다.');
    }
    if (!session.acceptingWrites) throw new Error('무압축 녹화 세션이 이미 종료 중입니다.');
    return session;
  }

  writeLosslessFrame(payload = {}, { webContentsId } = {}) {
    let session;
    let frame;
    try {
      session = this.getOwnedLosslessSession(payload.sessionId, webContentsId);
      frame = toBoundedBuffer(payload.buffer, MAX_LOSSLESS_FRAME_BYTES);
      if (frame.length !== session.frameBytes) {
        throw new Error('무압축 프레임 크기가 녹화 해상도와 일치하지 않습니다.');
      }
    } catch (error) {
      return Promise.reject(error);
    }
    const timestampUs = Number(payload.timestampUs);
    return this.enqueueLosslessWrite(session, frame, {
      audio: false,
      timestampUs: Number.isFinite(timestampUs) && timestampUs >= 0 ? Math.round(timestampUs) : null
    });
  }

  writeLosslessAudio(payload = {}, { webContentsId } = {}) {
    let session;
    let chunk;
    try {
      session = this.getOwnedLosslessSession(payload.sessionId, webContentsId);
      chunk = toBoundedBuffer(payload.buffer, MAX_IPC_CHUNK_BYTES);
      if (chunk.length % (session.audioChannels * 2) !== 0) {
        throw new Error('무압축 PCM 오디오 블록 크기가 채널 구성과 일치하지 않습니다.');
      }
    } catch (error) {
      return Promise.reject(error);
    }
    return this.enqueueLosslessWrite(session, chunk, { audio: true });
  }

  enqueueLosslessWrite(session, chunk, { audio, timestampUs = null }) {
    if (session.queuedBytes + chunk.length > (session.maxQueuedBytes || this.maxSessionQueuedBytes)) {
      session.failed = '무압축 녹화 쓰기 대기열이 허용 한도를 초과했습니다.';
      return Promise.reject(new Error(session.failed));
    }
    session.queuedBytes += chunk.length;
    const chainName = audio ? 'audioWriteChain' : 'rawWriteChain';
    const handle = audio ? session.audioHandle : session.rawHandle;
    const task = async () => {
      if (session.failed) throw new Error(session.failed);
      const goodBytes = audio ? session.audioBytes : session.rawBytes;
      let offset = 0;
      try {
        while (offset < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
          if (!Number.isFinite(bytesWritten) || bytesWritten <= 0) {
            throw new Error('무압축 녹화 파일 쓰기가 진행되지 않았습니다.');
          }
          offset += bytesWritten;
        }
      } catch (error) {
        // Keep the raw stream aligned to whole frames / PCM blocks for reconstruction.
        if (offset > 0) await handle.truncate(goodBytes).catch(() => {});
        throw error;
      }
      if (audio) session.audioBytes += chunk.length;
      else {
        session.rawBytes += chunk.length;
        session.frameCount += 1;
        session.lastWriteAt = Date.now();
        if (timestampUs != null) {
          if (session.firstFrameTimestampUs == null) session.firstFrameTimestampUs = timestampUs;
          session.lastFrameTimestampUs = timestampUs;
        }
        placeLosslessFrame(session.timeline, {
          fps: session.fps,
          firstTimestampUs: session.firstFrameTimestampUs,
          timestampUs
        });
      }

      const totalBytes = session.rawBytes + session.audioBytes;
      if (totalBytes - session.lastSpaceCheckBytes >= 256 * 1024 * 1024) {
        session.lastSpaceCheckBytes = totalBytes;
        const available = await freeBytes(session.recordingsDir);
        if (available == null && !session.diskCheckUnavailableWarned) {
          session.diskCheckUnavailableWarned = true;
          this.emit('app:notice', {
            level: 'warn',
            messageKey: 'losslessDiskSpaceUnknown'
          });
        } else if (available != null && available < Math.max(
          MIN_FREE_BYTES_TO_CONTINUE,
          session.rawBytes * 0.8 + MIN_FREE_BYTES_TO_START
        )) {
          session.failed = '저장 공간이 거의 없어 무압축 녹화를 중지해야 합니다.';
          this.emit('recording:disk-full', { sessionId: session.sessionId });
        }
      }
      return {
        frames: session.frameCount,
        bytes: session.rawBytes + session.audioBytes,
        warning: session.failed
      };
    };
    const result = session[chainName].then(task).catch((error) => {
      session.failed = error?.message || String(error);
      throw error;
    }).finally(() => {
      session.queuedBytes = Math.max(0, session.queuedBytes - chunk.length);
    });
    session[chainName] = result.catch(() => {});
    return result;
  }

  stopLossless(payload = {}, { webContentsId } = {}) {
    const existing = this.finalizing.get(payload.sessionId);
    if (existing) {
      if (existing.webContentsId != null && webContentsId != null
        && existing.webContentsId !== webContentsId) {
        return Promise.reject(new Error('무압축 녹화 세션에 접근할 수 없습니다.'));
      }
      return existing.promise;
    }
    return this.runFileMutation(() => {
      const active = this.finalizing.get(payload.sessionId);
      if (active) {
        if (active.webContentsId != null && webContentsId != null
          && active.webContentsId !== webContentsId) {
          throw new Error('무압축 녹화 세션에 접근할 수 없습니다.');
        }
        return { promise: active.promise };
      }
      const session = this.losslessSessions.get(payload.sessionId);
      if (!session) return { promise: Promise.resolve(null) };
      if (session.webContentsId != null && webContentsId != null
        && session.webContentsId !== webContentsId) {
        throw new Error('무압축 녹화 세션에 접근할 수 없습니다.');
      }
      session.acceptingWrites = false;
      this.losslessSessions.delete(payload.sessionId);
      const entry = {
        promise: null,
        webContentsId: session.webContentsId,
        paths: new Set(this.sessionTempPaths(session))
      };
      const promise = this.finishLosslessSession(session, payload)
        .finally(() => {
          if (this.finalizing.get(payload.sessionId)?.promise === promise) {
            this.finalizing.delete(payload.sessionId);
          }
          // Drop this session's names from the owner file (or the file itself) now.
          return this.touchOwnerHeartbeat();
        });
      entry.promise = promise;
      this.finalizing.set(payload.sessionId, entry);
      return { promise };
    }).then(({ promise }) => promise);
  }

  async closeLosslessHandles(session) {
    if (!session || session.handlesClosed) return;
    session.handlesClosed = true;
    const results = await Promise.allSettled([
      session.rawHandle?.close(),
      session.audioHandle?.close()
    ]);
    const rejected = results.find((result) => result.status === 'rejected');
    if (rejected) session.failed = rejected.reason?.message || String(rejected.reason);
  }

  async finishLosslessSession(session, payload = {}) {
    await Promise.allSettled([session.rawWriteChain, session.audioWriteChain]);
    await this.closeLosslessHandles(session);
    if (!session.frameCount || !session.rawBytes) {
      await Promise.allSettled([
        fs.rm(session.rawPath, { force: true }),
        fs.rm(session.audioPath, { force: true }),
        fs.rm(session.manifestPath, { force: true })
      ]);
      return null;
    }

    const requestedDurationMs = Number(payload.durationMs);
    const durationMs = Math.max(1, boundedDurationMs(
      Number.isFinite(requestedDurationMs) && requestedDurationMs > 0
        ? requestedDurationMs
        : Number.NaN,
      Date.now() - session.startedAtMs
    ));
    const payloadMeta = normalizeRecordingMeta(payload.meta);
    const frameSpanMs = session.frameCount > 1
      && session.firstFrameTimestampUs != null && session.lastFrameTimestampUs != null
      ? Math.max(0, (session.lastFrameTimestampUs - session.firstFrameTimestampUs) / 1000)
      : 0;
    const effectiveFps = Math.max(0.1, Math.min(240, frameSpanMs > 0
      ? (session.frameCount - 1) * 1000 / frameSpanMs
      : session.frameCount * 1000 / durationMs));
    const droppedFrames = Math.max(0, Number(payloadMeta.droppedFrames) || 0);
    const inputFrames = Math.max(
      session.frameCount + droppedFrames,
      Number(payloadMeta.inputFrames) || 0
    );
    const performanceDegraded = droppedFrames > 0
      || (durationMs >= 3000 && effectiveFps < session.fps * 0.85);
    const performanceWarning = !performanceDegraded
      ? null
      : droppedFrames > 0
        ? `저장 장치 처리 속도로 인해 ${droppedFrames}개 프레임이 누락되었고 실제 FPS는 ${effectiveFps.toFixed(1)}입니다.`
        : `저장 장치 처리 속도로 인해 실제 FPS가 ${effectiveFps.toFixed(1)}로 낮아졌습니다.`;
    const explicitFailure = session.failed || (
      typeof payload.failureReason === 'string' && payload.failureReason.trim()
        ? payload.failureReason.trim().slice(0, 500)
        : null
    );
    const failureReason = explicitFailure;
    const outputBase = failureReason ? `${session.baseName}_partial` : session.baseName;
    let target = numberedPath(session.recordingsDir, outputBase, 'avi', 0);
    const finalizingPath = session.finalizingPath || path.join(
      await paths.ensureOwnedTempDir(session.recordingsDir),
      `rp4-${session.sessionId}.lossless-finalizing.avi`
    );
    const audioStats = await statFile(session.audioPath);
    const hasAudio = Boolean(audioStats?.size);
    const expectedAudioBytes = durationMs / 1000
      * session.audioSampleRate * session.audioChannels * 2;
    const audioPadded = hasAudio && audioStats.size < expectedAudioBytes * 0.98;
    const timelinePlan = planLosslessTimeline(session.timeline, {
      frameCount: session.frameCount,
      fps: session.fps,
      durationMs
    });
    const muxFrames = timelinePlan ? timelinePlan.totalSlots : session.frameCount;
    const muxDurationMs = timelinePlan ? timelinePlan.totalSlots * 1000 / session.fps : durationMs;
    const feedStdin = timelinePlan?.needsFeed
      ? (stream) => feedLosslessFrames(stream, {
        rawPath: session.rawPath,
        frameBytes: session.frameBytes,
        frameCount: session.frameCount,
        plan: timelinePlan
      })
      : null;
    const args = [
      '-y',
      '-f', 'rawvideo',
      '-pixel_format', 'bgra',
      '-video_size', `${session.width}x${session.height}`,
      '-framerate', timelinePlan ? String(session.fps) : effectiveFps.toFixed(6),
      '-i', feedStdin ? 'pipe:0' : session.rawPath
    ];
    if (hasAudio) {
      args.push(
        '-f', 's16le',
        '-ar', String(session.audioSampleRate),
        '-ac', String(session.audioChannels),
        '-i', session.audioPath
      );
    }
    args.push(
      '-map', '0:v:0',
      ...(hasAudio ? ['-map', '1:a:0?'] : []),
      '-c:v', 'rawvideo',
      '-pix_fmt', 'bgr24',
      ...(hasAudio ? ['-af', 'apad', '-c:a', 'pcm_s16le', '-shortest'] : []),
      finalizingPath
    );

    await fs.rm(finalizingPath, { force: true }).catch(() => {});
    let validated = false;
    try {
      const jobId = `lossless:${session.sessionId}`;
      await ffmpeg.run(args, {
        jobId,
        totalDurationMs: muxDurationMs,
        inputBytes: muxFrames * session.frameBytes + (audioStats?.size || 0),
        feedStdin,
        onProgress: (ratio) => this.emit('recording:convert-progress', {
          phase: 'lossless-finalize',
          ratio
        })
      });
      await ffmpeg.validateMedia(finalizingPath, {
        expectedDurationMs: muxDurationMs,
        expectedFrames: muxFrames,
        requireAudio: hasAudio,
        maxDurationRatio: 1.05,
        jobId
      });
      validated = true;
      // A file ID (NTFS, POSIX) proves a hard-link commit without reading the file. Lossless
      // AVIs are often tens of GB, so the SHA-256 is computed only when the commit has to
      // fall back to a copy, and recorded in the journal before that copy starts.
      const stagedIdentity = await fileIdentity(finalizingPath);
      if (!stagedIdentity) {
        throw new Error('무압축 최종화 파일의 정체성을 확인할 수 없습니다.');
      }
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const journal = {
          ...(session.manifest || {}),
          version: 3,
          state: 'ready-to-commit',
          targetName: path.basename(target),
          durationMs,
          frameCount: session.frameCount,
          stagedIdentity,
          stagedContentIdentity: contentIdentityFromFileIdentity(stagedIdentity)
        };
        await writeJsonAtomic(session.manifestPath, journal);
        try {
          // Commit without replacing an unrelated file that may have appeared after the
          // name check. The journal still points at the staged file if the app crashes.
          const commit = await commitFileNoClobber(finalizingPath, target, {
            onCopyPrepared: async (copiedContentIdentity) => {
              await writeJsonAtomic(session.manifestPath, {
                ...journal,
                stagedContentIdentity: copiedContentIdentity
              });
            }
          });
          // The copy fallback already compared the target with the staged content.
          const verified = commit.sourceContentIdentity
            ? true
            : await fileMatchesIdentity(target, stagedIdentity);
          if (!verified) {
            throw new Error('커밋된 무압축 AVI의 정체성을 확인할 수 없습니다.');
          }
          break;
        } catch (error) {
          if (error?.code !== 'EEXIST' || attempt === 499) throw error;
          target = numberedPath(session.recordingsDir, outputBase, 'avi', attempt + 1);
        }
      }
    } catch (error) {
      if (!validated) await fs.rm(finalizingPath, { force: true }).catch(() => {});
      throw new Error(
        `무압축 AVI를 마무리하지 못했습니다. 원본 프레임은 ${session.rawPath}에 보존했습니다. ${error?.message || error}`,
        { cause: error }
      );
    }

    // Keep the manifest until both raw cleanup and metadata persistence succeed. A crash
    // after publishing the AVI can then restore ownership without rebuilding a duplicate.
    const cleanup = await Promise.allSettled([
      fs.rm(session.rawPath, { force: true }),
      fs.rm(session.audioPath, { force: true })
    ]);
    const cleanupComplete = cleanup.every((result) => result.status === 'fulfilled');
    if (!cleanupComplete) {
      // Preserve the ready-to-commit journal when raw cleanup is blocked. Startup can
      // verify the committed AVI and retry deletion instead of rebuilding a duplicate.
      this.emit('app:notice', {
        level: 'warn',
        message: '무압축 원본 정리는 다음 실행에서 다시 시도합니다.'
      });
    }
    const stats = await statFile(target);
    const meta = {
      ...session.meta,
      ...payloadMeta,
      format: 'avi',
      recordedContainer: 'avi',
      recordedCodec: 'rawvideo',
      recordedAudioCodec: hasAudio ? 'pcm_s16le' : 'none',
      lossless: true,
      hardwareEncoding: false,
      requestedFps: session.fps,
      fps: effectiveFps,
      status: failureReason ? 'partial' : 'complete',
      partial: Boolean(failureReason),
      failureReason,
      outcome: failureReason ? 'partial' : 'exact',
      durationMs,
      capturedFrames: session.frameCount,
      inputFrames,
      droppedFrames,
      effectiveFps,
      firstFrameTimestampUs: session.firstFrameTimestampUs,
      lastFrameTimestampUs: session.lastFrameTimestampUs,
      performanceDegraded,
      qualityStatus: performanceDegraded ? 'degraded' : 'normal',
      integrityStatus: failureReason ? 'partial' : 'complete',
      performanceWarning,
      audioPadded,
      stoppedAt: new Date().toISOString(),
      bytes: stats?.size || 0
    };
    const metadataPersisted = await this.setMetadata(target, meta);
    if (cleanupComplete && metadataPersisted) {
      await fs.rm(session.manifestPath, { force: true }).catch(() => {});
    }
    if (performanceWarning) {
      this.emit('app:notice', {
        level: 'warn',
        messageKey: droppedFrames > 0 ? 'losslessPerformanceDropped' : 'losslessPerformanceFps',
        params: { frames: droppedFrames, fps: effectiveFps.toFixed(1) }
      });
    }
    return {
      ...this.toDto(target, stats, meta),
      status: meta.status,
      failureReason,
      outcome: meta.outcome,
      converted: false,
      conversionError: null
    };
  }

  write(payload = {}, { webContentsId } = {}) {
    const session = this.sessions.get(payload.sessionId);
    if (!session) {
      return Promise.reject(new Error('녹화 세션을 찾을 수 없습니다.'));
    }
    // Only the renderer that opened the session may write to it.
    if (session.webContentsId != null && webContentsId != null && session.webContentsId !== webContentsId) {
      return Promise.reject(new Error('녹화 세션에 접근할 수 없습니다.'));
    }
    if (!session.acceptingWrites) {
      return Promise.reject(new Error('녹화 세션이 이미 종료 중입니다.'));
    }

    let chunk;
    try {
      chunk = toBoundedBuffer(payload.buffer, MAX_IPC_CHUNK_BYTES);
    } catch (error) {
      return Promise.reject(error);
    }

    const terminal = payload.terminal === true;
    let segmentIndex = 0;
    if (session.segmentedClip) {
      segmentIndex = Number(payload.segmentIndex);
      if (!Number.isInteger(segmentIndex) || segmentIndex < 0 || segmentIndex > 1024) {
        return Promise.reject(new Error('클립 세그먼트 번호가 올바르지 않습니다.'));
      }
      if (segmentIndex < session.highestQueuedSegmentIndex
        || segmentIndex > session.highestQueuedSegmentIndex + 1) {
        return Promise.reject(new Error('클립 세그먼트 순서가 올바르지 않습니다.'));
      }
      session.highestQueuedSegmentIndex = Math.max(session.highestQueuedSegmentIndex, segmentIndex);
    }
    if (session.queuedBytes + chunk.length > this.maxSessionQueuedBytes) {
      session.failed = '녹화 쓰기 대기열이 허용 한도를 초과했습니다.';
      return Promise.reject(new Error(session.failed));
    }
    session.queuedBytes += chunk.length;
    const writeTask = async () => {
      // After a soft stop (queue limit, low disk) the file is intact, so the recorder's
      // final chunks may still be appended. After an I/O error the file ends at the last
      // good chunk, and anything appended past that point would be unreadable.
      if (session.failed && (!terminal || session.ioFailed)) throw new Error(session.failed);

      let chunkStartPosition = null;
      try {
        if (session.segmentedClip && segmentIndex !== session.currentSegmentIndex) {
          await this.closeSessionHandle(session);
          const segmentPath = path.join(
            path.dirname(session.tempPath),
            `rp4-${crypto.randomUUID()}.part.${session.recordedContainer}`
          );
          // Recovery can run independently after startup. Publish a pending path before
          // opening it so the narrow open→segmentPaths gap cannot be mistaken for an
          // orphaned clip segment.
          session.pendingTempPaths.add(segmentPath);
          try {
            session.handle = await fs.open(segmentPath, 'wx');
          } finally {
            session.pendingTempPaths.delete(segmentPath);
          }
          session.handleClosed = false;
          session.currentSegmentIndex = segmentIndex;
          session.segmentPaths.push(segmentPath);
          session.currentFileBytes = 0;
        }
        chunkStartPosition = Number(session.currentFileBytes) || 0;
        let offset = 0;
        while (offset < chunk.length) {
          const { bytesWritten } = await session.handle.write(
            chunk,
            offset,
            chunk.length - offset
          );
          if (!Number.isFinite(bytesWritten) || bytesWritten <= 0) {
            throw new Error('파일 쓰기가 진행되지 않았습니다.');
          }
          offset += bytesWritten;
          session.bytes += bytesWritten;
          session.currentFileBytes = (Number(session.currentFileBytes) || 0) + bytesWritten;
          session.lastWriteAt = Date.now();
        }
      } catch (error) {
        // Surface the failure instead of continuing to produce a corrupt file.
        session.failed = `녹화 데이터를 디스크에 쓸 수 없습니다. ${error.message}`;
        session.ioFailed = true;
        if (chunkStartPosition != null && !session.handleClosed) {
          // Drop a half-written chunk so the partial recording ends on a whole chunk.
          await session.handle.truncate(chunkStartPosition).catch(() => {});
        }
        throw new Error(session.failed, { cause: error });
      }

      // Periodically re-check headroom so we can stop deliberately near a full disk.
      if (session.bytes - (session.lastSpaceCheckBytes || 0) > 64 * 1024 * 1024) {
        session.lastSpaceCheckBytes = session.bytes;
        const available = await freeBytes(session.recordingsDir);
        if (available == null && !session.diskCheckUnavailableWarned) {
          session.diskCheckUnavailableWarned = true;
          this.emit('app:notice', {
            level: 'warn',
            messageKey: 'recordingDiskSpaceUnknown'
          });
        } else if (available != null && available < MIN_FREE_BYTES_TO_CONTINUE) {
          session.failed = '저장 공간이 거의 없어 녹화를 중지해야 합니다.';
          this.emit('recording:disk-full', { sessionId: payload.sessionId });
        }
      }

      return { bytes: session.bytes, warning: session.failed || null };
    };

    const result = session.writeChain.then(writeTask)
      .finally(() => {
        session.queuedBytes = Math.max(0, session.queuedBytes - chunk.length);
      });
    session.writeChain = result.catch(() => {});
    return result;
  }

  /**
   * Closes the file and moves it into place. When the recorded container already matches
   * the requested format this is a rename and returns immediately; conversion only
   * happens for genuinely mismatched codecs.
   */
  stop(payload = {}, { webContentsId } = {}) {
    const existing = this.finalizing.get(payload.sessionId);
    if (existing) {
      if (existing.webContentsId != null && webContentsId != null
        && existing.webContentsId !== webContentsId) {
        return Promise.reject(new Error('녹화 세션에 접근할 수 없습니다.'));
      }
      return existing.promise;
    }

    return this.runFileMutation(() => {
      const active = this.finalizing.get(payload.sessionId);
      if (active) {
        if (active.webContentsId != null && webContentsId != null
          && active.webContentsId !== webContentsId) {
          throw new Error('녹화 세션에 접근할 수 없습니다.');
        }
        return { promise: active.promise };
      }
      const session = this.sessions.get(payload.sessionId);
      if (!session) return { promise: Promise.resolve(null) };
      if (session.webContentsId != null && webContentsId != null
        && session.webContentsId !== webContentsId) {
        throw new Error('녹화 세션에 접근할 수 없습니다.');
      }

      session.acceptingWrites = false;
      this.sessions.delete(payload.sessionId);
      const entry = {
        promise: null,
        webContentsId: session.webContentsId,
        paths: new Set(this.sessionTempPaths(session))
      };
      const promise = this.finishSession(session, payload)
        .finally(() => {
          if (this.finalizing.get(payload.sessionId)?.promise === promise) {
            this.finalizing.delete(payload.sessionId);
          }
          // Drop this session's names from the owner file (or the file itself) now.
          return this.touchOwnerHeartbeat();
        });
      entry.promise = promise;
      this.finalizing.set(payload.sessionId, entry);
      return { promise };
    }).then(({ promise }) => promise);
  }

  async finishSession(session, payload = {}) {
    await session.writeChain.catch(() => {});
    await this.closeSessionHandle(session);

    if (session.segmentedClip && session.segmentPaths.length > 1 && !session.failed) {
      const combinedPath = path.join(
        path.dirname(session.tempPath),
        `rp4-${crypto.randomUUID()}.part.${session.recordedContainer}`
      );
      this.addFinalizingPath(session.sessionId, combinedPath);
      try {
        const sourceSegments = [...session.segmentPaths];
        const expectsAudio = Boolean(session.meta.hasSystemAudio || session.meta.hasMic);
        await ffmpeg.concatSegments(session.segmentPaths, combinedPath, {
          outpointsMs: Array.isArray(session.meta.segmentOutpointsMs)
            && session.meta.segmentOutpointsMs.length === session.segmentPaths.length
            ? session.meta.segmentOutpointsMs
            : null,
          jobId: `clip-concat:${session.baseName}`,
          totalDurationMs: Number(payload.durationMs) || Number(session.meta.durationMs) || 0,
          requireAudio: expectsAudio,
          onProgress: (ratio) => this.emit('recording:convert-progress', {
            phase: 'clip-concat',
            ratio
          })
        });
        await ffmpeg.validateMedia(combinedPath, {
          expectedDurationMs: Number(payload.durationMs) || Number(session.meta.durationMs) || 0,
          requireAudio: expectsAudio
        });
        session.tempPath = combinedPath;
        session.segmentPaths = [combinedPath];
        // Do not drop the source epochs until the user-visible clip itself has committed.
        // A cleanup journal will remove them on a later launch if Windows/AV temporarily
        // keeps one open, rather than recovering each epoch as an extra recording.
        for (const filePath of sourceSegments) {
          if (filePath !== combinedPath) session.cleanupTempPaths.add(filePath);
        }
      } catch (error) {
        await fs.rm(combinedPath, { force: true }).catch(() => {});
        // A recent clip has a privacy boundary, so an untrimmed epoch must never be
        // published. Fall back to the newest epoch alone: finalize() re-encodes it to the
        // clip window and saves it as a partial clip. Older epochs are removed with it.
        const newest = session.segmentPaths[session.segmentPaths.length - 1];
        for (const filePath of session.segmentPaths) {
          if (filePath !== newest) session.cleanupTempPaths.add(filePath);
        }
        session.tempPath = newest;
        session.clipConcatFailure = `클립 세그먼트를 결합하지 못해 마지막 구간만 저장했습니다. ${error?.message || error}`
          .slice(0, 500);
      }
    }

    const tempStats = await statFile(session.tempPath);
    session.bytes = Math.max(session.bytes, tempStats?.size || 0);
    if (session.bytes === 0) {
      await this.discardSessionTemps(session);
      return null;
    }

    const requestedDurationMs = Number(payload.durationMs);
    const durationMs = boundedDurationMs(
      Number.isFinite(requestedDurationMs) && requestedDurationMs > 0
        ? requestedDurationMs
        : Number.NaN,
      Date.now() - session.startedAtMs
    );

    const failureReason = session.failed || (
      typeof payload.failureReason === 'string' && payload.failureReason.trim()
        ? payload.failureReason.trim().slice(0, 500)
        : null
    );
    if (failureReason && session.forceRemux) {
      // A failed recent clip is never saved untrimmed: whatever reached disk may start
      // before the clip window. The renderer keeps the in-memory buffer for a retry.
      await this.discardSessionTemps(session);
      return null;
    }
    const finalized = failureReason
      ? await this.keepPartial(session, failureReason, { durationMs })
      : await this.finalize(session, { durationMs });
    const savedDurationMs = Number(finalized.durationMs) > 0 ? Number(finalized.durationMs) : durationMs;
    const stats = await statFile(finalized.filePath);
    const outcome = finalized.partial
      ? 'partial'
      : finalized.conversionError ? 'original-preserved' : 'exact';
    const verificationPending = Boolean(finalized.verificationPending);
    const meta = {
      ...session.meta,
      ...normalizeRecordingMeta(payload.meta),
      format: finalized.format,
      converted: finalized.converted,
      conversionError: finalized.conversionError || null,
      status: finalized.partial ? 'partial' : verificationPending ? 'verifying' : 'complete',
      partial: Boolean(finalized.partial),
      failureReason: finalized.failureReason || null,
      outcome,
      durationMs: savedDurationMs,
      stoppedAt: new Date().toISOString(),
      bytes: stats?.size || 0
    };

    const metadataPersisted = await this.setMetadata(finalized.filePath, meta);
    if (metadataPersisted && !finalized.cleanupPending && finalized.journalPath) {
      await fs.rm(finalized.journalPath, { force: true }).catch(() => {});
    }

    if (verificationPending) {
      this.enqueueVerification(
        finalized.filePath,
        savedDurationMs,
        finalized.optimizable,
        Boolean(meta.hasSystemAudio || meta.hasMic)
      );
    } else if (finalized.optimizable && this.settings.value.optimizeMp4) {
      this.enqueueOptimize(finalized.filePath, savedDurationMs);
    }

    return {
      ...this.toDto(finalized.filePath, stats, meta),
      converted: finalized.converted,
      conversionError: finalized.conversionError || null,
      status: meta.status,
      failureReason: meta.failureReason,
      outcome
    };
  }

  async closeSessionHandle(session) {
    if (!session || session.handleClosed) return;
    session.handleClosed = true;
    try {
      // One flush per recording (not per chunk): the file is committed and indexed as
      // complete right after this, so it must not survive a power loss as zero-filled data.
      // A failed flush must never skip the close, so guard the call itself too.
      try {
        await session.handle.sync?.();
      } catch {
        // Best effort: the close below still reports a real write failure.
      }
      await session.handle.close();
    } catch (error) {
      const message = `녹화 파일을 닫는 중 오류가 발생했습니다. ${error?.message || error}`;
      session.failed = session.failed ? `${session.failed} ${message}`.slice(0, 500) : message.slice(0, 500);
    }
  }

  /**
   * Decides between three outcomes, cheapest first:
   *  1. rename       – recorded container already matches the target (the normal path)
   *  2. stream copy   – right codec, wrong container
   *  3. re-encode     – codec cannot go into the target container at all
   */
  async finalize(session, { durationMs }) {
    const { targetFormat, recordedContainer, recordedCodec, recordedAudioCodec } = session;
    const canStreamCopyToMp4 = targetFormat === 'mp4' && recordedCodec === 'h264';
    const expectsAudio = Boolean(session.meta.hasSystemAudio || session.meta.hasMic);
    const inheritedCleanupPaths = [...(session.cleanupTempPaths || [])];
    const commitArtifact = async (sourcePath, extension, cleanupPaths = [], commitDurationMs = durationMs) => (
      await this.commitArtifactToUnique({
        sourcePath,
        recordingsDir: session.recordingsDir,
        baseName: session.baseName,
        extension,
        cleanupPaths: [...inheritedCleanupPaths, ...cleanupPaths],
        meta: session.meta,
        durationMs: commitDurationMs
      })
    );

    // A user-visible recent clip has an exact privacy boundary. Re-encode across the
    // start boundary rather than stream-copying from a preceding H.264 keyframe.
    if (session.forceRemux) {
      const staging = await recordingStagingPath(session.recordingsDir, targetFormat);
      const requestedRecentMs = Number(session.meta.trimRecentMs) || durationMs;
      const endOffsetMs = Math.max(0, Number(session.meta.trimEndOffsetMs) || 0);
      let recentDurationMs = requestedRecentMs;
      try {
        this.emit('recording:convert-progress', { phase: 'clip', ratio: 0 });
        const progress = (ratio) => this.emit('recording:convert-progress', { phase: 'clip', ratio });

        // The renderer estimates the window from wall-clock epoch times, which run ahead of
        // the encoded timeline (each epoch switch loses a few frames). Measure what was
        // actually encoded so a buffer shorter than the target is not rejected as "too
        // short" and the saved duration matches the file.
        const fps = Math.max(1, Math.min(240, Number(session.meta.fps) || 60));
        const contentEndMs = await ffmpeg.measureStreamEndMs(session.tempPath, {
          frameMs: 1000 / fps,
          jobId: `clip:${session.baseName}`
        });
        if (contentEndMs > endOffsetMs) {
          recentDurationMs = Math.max(1, Math.min(requestedRecentMs, Math.round(contentEndMs - endOffsetMs)));
        }

        await ffmpeg.trimRecentPrecisely(session.tempPath, staging, {
          durationMs: recentDurationMs,
          endOffsetMs,
          knownEndMs: contentEndMs,
          fps: session.meta.fps,
          bitrateMbps: session.meta.bitrateMbps,
          audioBitrateKbps: session.meta.audioBitrateKbps,
          encoderPreset: session.meta.encoderPreset,
          requireAudio: expectsAudio,
          jobId: `clip:${session.baseName}`,
          onProgress: progress
        });
        // After a failed epoch concat only the newest epoch is trimmed, and it may be
        // shorter than the clip window. `-t` still caps it at the window.
        const newestOnly = Boolean(session.clipConcatFailure);
        const validated = await ffmpeg.validateMedia(staging, {
          expectedDurationMs: newestOnly ? 0 : recentDurationMs,
          requireAudio: expectsAudio,
          maxDurationRatio: 1.05
        });
        if (newestOnly && !(validated.durationMs > 0)) {
          throw new Error('마지막 클립 구간에 저장할 장면이 없습니다.');
        }
        const savedDurationMs = newestOnly
          ? Math.min(recentDurationMs, Math.round(validated.durationMs))
          : recentDurationMs;
        const committed = await commitArtifact(
          staging,
          targetFormat,
          [session.tempPath],
          savedDurationMs
        );
        return {
          filePath: committed.target,
          format: targetFormat,
          converted: true,
          optimizable: false,
          cleanupPending: committed.cleanupPending,
          journalPath: committed.journalPath,
          durationMs: savedDurationMs,
          ...(newestOnly ? { partial: true, failureReason: session.clipConcatFailure } : {})
        };
      } catch (error) {
        await fs.rm(staging, { force: true }).catch(() => {});
        // Never fall back to the whole untrimmed buffer for a recent clip. The renderer
        // reports the failure and keeps the in-memory buffer so the user can retry.
        await this.discardSessionTemps(session);
        throw new Error(`클립의 최근 구간을 잘라내지 못해 저장하지 않았습니다. ${error?.message || error}`
          .slice(0, 500), { cause: error });
      }
    }

    if (recordedContainer === 'webm' && targetFormat === 'webm' && !session.segmentedClip) {
      // MediaRecorder writes WebM as a live stream with no duration and no cue index, so
      // players cannot show the length or seek well. A stream-copy pass adds both. If it
      // fails, the recording is saved exactly as recorded, as before.
      const staging = await recordingStagingPath(session.recordingsDir, 'webm');
      this.addFinalizingPath(session.sessionId, staging);
      try {
        this.emit('recording:convert-progress', { phase: 'remux', ratio: 0 });
        await ffmpeg.remux(session.tempPath, staging, {
          totalDurationMs: durationMs,
          requireAudio: expectsAudio,
          onProgress: (ratio) => this.emit('recording:convert-progress', { phase: 'remux', ratio })
        });
        await ffmpeg.validateMedia(staging, { expectedDurationMs: durationMs, requireAudio: expectsAudio });
        const committed = await commitArtifact(staging, 'webm', [session.tempPath]);
        return {
          filePath: committed.target,
          format: 'webm',
          converted: false,
          optimizable: false,
          cleanupPending: committed.cleanupPending,
          journalPath: committed.journalPath
        };
      } catch {
        await fs.rm(staging, { force: true }).catch(() => {});
      }
    }

    if (recordedContainer === targetFormat) {
      const committed = await commitArtifact(session.tempPath, targetFormat);
      return {
        filePath: committed.target,
        format: targetFormat,
        converted: false,
        cleanupPending: committed.cleanupPending,
        journalPath: committed.journalPath,
        // A stream-copy pass moves the moov atom to the front. It is optional, runs in
        // the background, and never delays the save.
        optimizable: targetFormat === 'mp4',
        verificationPending: true
      };
    }

    if (canStreamCopyToMp4) {
      const staging = await recordingStagingPath(session.recordingsDir, 'mp4');
      try {
        this.emit('recording:convert-progress', { phase: 'remux', ratio: 0 });
        const remuxOptions = {
          totalDurationMs: durationMs,
          audioBitrateKbps: session.meta.audioBitrateKbps,
          requireAudio: expectsAudio,
          onProgress: (ratio) => this.emit('recording:convert-progress', { phase: 'remux', ratio })
        };
        if (recordedAudioCodec === 'opus') {
          await ffmpeg.remuxH264ToMp4(session.tempPath, staging, remuxOptions);
        } else {
          await ffmpeg.remux(session.tempPath, staging, remuxOptions);
        }
        await ffmpeg.validateMedia(staging, { expectedDurationMs: durationMs, requireAudio: expectsAudio });
        const committed = await commitArtifact(
          staging,
          'mp4',
          [session.tempPath]
        );
        return {
          filePath: committed.target,
          format: 'mp4',
          converted: true,
          optimizable: false,
          cleanupPending: committed.cleanupPending,
          journalPath: committed.journalPath
        };
      } catch (error) {
        await fs.rm(staging, { force: true }).catch(() => {});
        return this.keepOriginal(session, error, { durationMs });
      }
    }

    if (targetFormat === 'mp4') {
      const staging = await recordingStagingPath(session.recordingsDir, 'mp4');
      try {
        this.emit('recording:convert-progress', { phase: 'transcode', ratio: 0 });
        await ffmpeg.transcodeToMp4(session.tempPath, staging, {
          fps: session.meta.fps,
          bitrateMbps: session.meta.bitrateMbps,
          audioBitrateKbps: session.meta.audioBitrateKbps,
          encoderPreset: session.meta.encoderPreset,
          requireAudio: expectsAudio,
          totalDurationMs: durationMs,
          jobId: `convert:${session.baseName}`,
          onProgress: (ratio) => this.emit('recording:convert-progress', { phase: 'transcode', ratio })
        });
        await ffmpeg.validateMedia(staging, { expectedDurationMs: durationMs, requireAudio: expectsAudio });
        const committed = await commitArtifact(
          staging,
          'mp4',
          [session.tempPath]
        );
        return {
          filePath: committed.target,
          format: 'mp4',
          converted: true,
          optimizable: false,
          cleanupPending: committed.cleanupPending,
          journalPath: committed.journalPath
        };
      } catch (error) {
        await fs.rm(staging, { force: true }).catch(() => {});
        return this.keepOriginal(session, error, { durationMs });
      }
    }

    // Requested WebM but recorded something else: keep the real container rather than
    // lying about the extension.
    const committed = await commitArtifact(session.tempPath, recordedContainer);
    return {
      filePath: committed.target,
      format: recordedContainer,
      converted: false,
      optimizable: false,
      cleanupPending: committed.cleanupPending,
      journalPath: committed.journalPath
    };
  }

  /** Remove every temp file a session owns (used when nothing may be published). */
  async discardSessionTemps(session) {
    const targets = new Set([
      session.tempPath,
      ...(Array.isArray(session.segmentPaths) ? session.segmentPaths : []),
      ...(session.cleanupTempPaths ? [...session.cleanupTempPaths] : [])
    ].filter((filePath) => typeof filePath === 'string' && filePath));
    for (const filePath of targets) {
      // Retries cover a short-lived Windows/antivirus handle on a just-closed file.
      await fs.rm(filePath, { force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    }
  }

  /** Conversion failed: keep the untouched recording so nothing is ever lost. */
  async keepOriginal(session, error, { durationMs = 0 } = {}) {
    const committed = await this.commitArtifactToUnique({
      sourcePath: session.tempPath,
      recordingsDir: session.recordingsDir,
      baseName: `${session.baseName}_original`,
      extension: session.recordedContainer,
      cleanupPaths: [...(session.cleanupTempPaths || [])],
      meta: session.meta,
      durationMs
    });
    return {
      filePath: committed.target,
      format: session.recordedContainer,
      converted: false,
      optimizable: false,
      cleanupPending: committed.cleanupPending,
      journalPath: committed.journalPath,
      conversionError: error?.message || String(error)
    };
  }

  /** A write failed: preserve every byte under an explicit partial name. */
  async keepPartial(session, failureReason, { durationMs = 0 } = {}) {
    const committed = await this.commitArtifactToUnique({
      sourcePath: session.tempPath,
      recordingsDir: session.recordingsDir,
      baseName: `${session.baseName}_partial`,
      extension: session.recordedContainer,
      cleanupPaths: [...(session.cleanupTempPaths || [])],
      meta: session.meta,
      durationMs
    });
    return {
      filePath: committed.target,
      format: session.recordedContainer,
      converted: false,
      optimizable: false,
      cleanupPending: committed.cleanupPending,
      journalPath: committed.journalPath,
      partial: true,
      failureReason
    };
  }

  /**
   * Background faststart pass. The recording is already saved and listed before this
   * runs, so the user never waits for it.
   */
  async reconcileRecordingsDir({ _exclusive = false } = {}) {
    if (!_exclusive) {
      return this.runFileMutation(() => this.reconcileRecordingsDir({ _exclusive: true }));
    }
    if (this.reconciling) return { restored: 0, removed: 0, preservedCorrupt: 0, failed: [] };
    this.reconciling = true;
    try {
      await paths.ensureRecordingDirs(this.settings.recordingsDir);
      /*
       * A user-selected recordings directory is not an app-owned workspace.  Previous
       * builds treated names such as `video.mp4.optimizing-<uuid>.mp4` and
       * `video.mp4.backup-<uuid>` as proof of RP4 ownership, then deleted or replaced
       * them during startup reconciliation.  A filename is never sufficient authority to
       * mutate a user file, so legacy/un-journaled artifacts are intentionally preserved.
       *
       * New operations clean up their own artifacts in-process.  A future durable
       * replacement journal can opt in here with both path and identity checks; until
       * then, preservation is safer than guessing and avoids destructive recovery of an
       * unrelated sync/download file.
       */
      return { restored: 0, removed: 0, preservedCorrupt: 0, failed: [] };
    } finally {
      this.reconciling = false;
    }
  }

  enqueueOptimize(filePath, durationMs) {
    if (this.optimizationCancelled) return;
    const key = recordingWorkKey(filePath);
    if (this.deletingFiles.has(key)
      || this.optimizingFileKey === key
      || this.optimizeQueue.some((job) => (job.key || recordingWorkKey(job.filePath)) === key)) {
      return;
    }
    this.optimizeQueue.push({ filePath, durationMs, key });
    this.ensureOptimizeDrain();
  }

  ensureOptimizeDrain() {
    if (this.optimizationCancelled || this.optimizeDrainPromise) return;
    this.optimizeDrainPromise = this.drainOptimizeQueue()
      .finally(() => {
        this.optimizeDrainPromise = null;
        if (!this.optimizationCancelled && this.optimizeQueue.length > 0) {
          this.ensureOptimizeDrain();
        }
      });
  }

  enqueueVerification(filePath, durationMs, optimizable = false, requireAudio = false) {
    if (this.verificationCancelled) return Promise.resolve(false);
    const key = recordingWorkKey(filePath);
    if (this.verificationJobs.has(key)) return this.verificationJobs.get(key);

    let resolveJob;
    const promise = new Promise((resolve) => { resolveJob = resolve; });
    const job = {
      filePath,
      key,
      durationMs,
      optimizable,
      requireAudio: Boolean(requireAudio),
      jobId: `verify:${crypto.randomUUID()}`,
      promise,
      resolve: resolveJob
    };
    this.verificationJobs.set(key, promise);
    this.verificationQueue.push(job);
    this.ensureVerificationDrain();
    return promise;
  }

  ensureVerificationDrain() {
    if (this.verificationCancelled) return;
    while (this.verificationRunning.size < VERIFICATION_CONCURRENCY
      && this.verificationQueue.length > 0) {
      const job = this.verificationQueue.shift();
      this.verificationRunning.set(job.key, job);
      void this.runVerification(job).then(job.resolve, () => job.resolve(false)).finally(() => {
        this.verificationRunning.delete(job.key);
        if (this.verificationJobs.get(job.key) === job.promise) {
          this.verificationJobs.delete(job.key);
        }
        this.ensureVerificationDrain();
      });
    }
  }

  async runVerification(job) {
    const { filePath, key, durationMs, optimizable, requireAudio } = job;
    if (this.deletingFiles.has(key)) return false;
    const sourceIdentity = await fileIdentity(filePath);
    if (sourceIdentity) {
      const ownership = await this.metadataForFile(filePath, await statFile(filePath));
      if (ownership.changed) {
        void this.saveIndex().catch(() => { this.indexDirty = true; });
      }
      if (!normalizeStagedIdentity(ownership.meta.fileIdentity)
        || !(await fileMatchesIdentity(filePath, sourceIdentity))) {
        return false;
      }
    }
    this.emit('recording:verify', { filePath, state: 'start' });
    try {
      const contract = await ffmpeg.validateMedia(filePath, {
        expectedDurationMs: durationMs,
        requireAudio,
        jobId: job.jobId
      });
      if (this.deletingFiles.has(key)) return false;
      if (sourceIdentity && !(await fileMatchesIdentity(filePath, sourceIdentity))) {
        this.metadata.delete(filePath);
        void this.saveIndex().catch(() => { this.indexDirty = true; });
        this.emit('recording:verify', { filePath, state: 'skipped-source-changed' });
        return false;
      }
      const meta = this.metadata.get(filePath);
      if (meta) {
        await this.setMetadata(filePath, {
          ...meta,
          status: 'complete',
          partial: false,
          outcome: meta.outcome === 'exact' ? 'exact' : meta.outcome,
          verificationPending: false,
          failureReason: null,
          // Lets the optimizer skip a second full decode of this exact file.
          ...(sourceIdentity && contract
            ? {
                verifiedContract: {
                  durationMs: Number(contract.durationMs) || 0,
                  frameCount: Number(contract.frameCount) || 0,
                  identity: sourceIdentity
                }
              }
            : {})
        });
      }
      this.emit('recording:verify', { filePath, state: 'done' });
      if (optimizable && this.settings.value.optimizeMp4) {
        this.enqueueOptimize(filePath, durationMs);
      }
      return true;
    } catch (error) {
      if (this.deletingFiles.has(key)) return false;
      if (sourceIdentity && !(await fileMatchesIdentity(filePath, sourceIdentity))) {
        this.metadata.delete(filePath);
        void this.saveIndex().catch(() => { this.indexDirty = true; });
        this.emit('recording:verify', { filePath, state: 'skipped-source-changed' });
        return false;
      }
      if (error?.code === 'CANCELLED') {
        // Preserve `verifying`; startup will resume an interrupted background decode.
        this.emit('recording:verify', { filePath, state: 'cancelled' });
        return false;
      }
      const meta = this.metadata.get(filePath);
      if (error?.code === 'TIMEOUT') {
        if (meta) {
          await this.setMetadata(filePath, {
            ...meta,
            status: 'unverified',
            partial: false,
            outcome: 'unverified',
            verificationPending: true,
            failureReason: `저장된 미디어 검증 시간이 초과되었습니다. ${error?.message || error}`.slice(0, 500)
          });
        }
        this.emit('recording:verify', {
          filePath,
          state: 'timed-out',
          error: error?.message || String(error)
        });
        return false;
      }
      if (meta) {
        await this.setMetadata(filePath, {
          ...meta,
          status: 'invalid',
          partial: true,
          outcome: 'invalid',
          failureReason: `저장된 미디어를 검증하지 못했습니다. ${error?.message || error}`.slice(0, 500)
        });
      }
      this.emit('recording:verify', {
        filePath,
        state: 'failed',
        error: error?.message || String(error)
      });
      return false;
    }
  }

  async cancelAndDrainVerifications({ timeoutMs = VERIFICATION_SHUTDOWN_TIMEOUT_MS } = {}) {
    this.verificationCancelled = true;
    for (const job of this.verificationQueue.splice(0)) {
      if (this.verificationJobs.get(job.key) === job.promise) {
        this.verificationJobs.delete(job.key);
      }
      job.resolve(false);
    }

    const running = [...this.verificationRunning.values()];
    if (running.length === 0) return;
    let timer;
    await Promise.race([
      Promise.allSettled([
        ...running.map((job) => ffmpeg.cancel(job.jobId, { timeoutMs })),
        ...running.map((job) => job.promise)
      ]),
      new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, timeoutMs)); })
    ]);
    clearTimeout(timer);
  }

  async cancelVerification(filePath, { timeoutMs = VERIFICATION_SHUTDOWN_TIMEOUT_MS } = {}) {
    const key = recordingWorkKey(filePath);
    const remaining = [];
    for (const job of this.verificationQueue) {
      if (job.key !== key) {
        remaining.push(job);
        continue;
      }
      if (this.verificationJobs.get(job.key) === job.promise) {
        this.verificationJobs.delete(job.key);
      }
      job.resolve(false);
    }
    this.verificationQueue = remaining;

    const running = this.verificationRunning.get(key);
    if (!running) return true;
    const [, drained] = await Promise.all([
      ffmpeg.cancel(running.jobId, { timeoutMs }),
      ffmpeg.waitForClose(running.promise.then(() => true), timeoutMs)
    ]);
    return drained !== false;
  }

  /** Restarts direct-save validation that was interrupted by a previous app exit. */
  async resumePendingMediaJobs() {
    const recordingsDir = path.resolve(this.settings.recordingsDir).toLowerCase();
    let resumed = 0;
    for (const [filePath, meta] of this.metadata) {
      if (meta?.status !== 'verifying'
        && !(meta?.status === 'unverified' && meta.verificationPending === true)) continue;
      if (path.dirname(path.resolve(filePath)).toLowerCase() !== recordingsDir) continue;
      if (!(await paths.pathExists(filePath))) continue;
      resumed += 1;
      const durationMs = Number(meta.durationMs) || 0;
      const optimizable = String(meta.format || '').toLowerCase() === 'mp4';
      this.enqueueVerification(
        filePath,
        durationMs,
        optimizable,
        Boolean(meta.hasSystemAudio || meta.hasMic)
      );
    }
    return resumed;
  }

  async drainOptimizeQueue() {
    if (this.optimizing) return;
    this.optimizing = true;

    try {
      while (this.optimizeQueue.length > 0) {
        await this.waitForRecordingIdle();
        if (this.optimizationCancelled) break;
        const job = this.optimizeQueue.shift();
        const jobKey = job.key || recordingWorkKey(job.filePath);
        if (this.deletingFiles.has(jobKey)) continue;
        if (!(await paths.pathExists(job.filePath))) continue;
        if (this.deletingFiles.has(jobKey)) continue;

        const optimized = `${job.filePath}.optimizing-${crypto.randomUUID()}.mp4`;
        this.optimizingFilePath = job.filePath;
        this.optimizingFileKey = jobKey;
        this.optimizingJobId = `optimize:${crypto.randomUUID()}`;
        try {
          const before = await statFile(job.filePath);
          const sourceIdentity = await fileIdentity(job.filePath);
          const ownership = await this.metadataForFile(job.filePath, before);
          if (ownership.changed) {
            void this.saveIndex().catch(() => { this.indexDirty = true; });
          }
          // Only a file that still proves it is RP4-managed may be optimized in place.
          // A user can replace an old recording with a same-name download while this app
          // is open; that replacement must remain read-only to RP4.
          if (!sourceIdentity || !normalizeStagedIdentity(ownership.meta.fileIdentity)
            || !(await fileMatchesIdentity(job.filePath, sourceIdentity))) {
            continue;
          }
          const available = await freeBytes(path.dirname(job.filePath));
          const required = (before?.size || 0) * 1.1 + MIN_FREE_BYTES_TO_CONTINUE;
          if (available != null && available < required) {
            this.emit('recording:optimize', {
              filePath: job.filePath,
              state: 'skipped-low-space'
            });
            continue;
          }
          if (this.deletingFiles.has(jobKey)) continue;
          this.emit('recording:optimize', { filePath: job.filePath, state: 'start' });
          // The verification pass already decoded this exact file (same identity), so its
          // duration and frame count stand in for a second full decode.
          const verified = ownership.meta.verifiedContract;
          const reuseVerified = verified && Number(verified.frameCount) > 0
            && normalizeStagedIdentity(verified.identity)
            && await fileMatchesIdentity(job.filePath, verified.identity);
          const sourceContract = reuseVerified
            ? { durationMs: Number(verified.durationMs) || 0, frameCount: Number(verified.frameCount) }
            : await ffmpeg.validateMedia(job.filePath, {
              expectedDurationMs: job.durationMs,
              jobId: this.optimizingJobId
            }) || {};
          if (this.deletingFiles.has(jobKey)) continue;
          if (!(await fileMatchesIdentity(job.filePath, sourceIdentity))) {
            throw codedError('SOURCE_CHANGED', '최적화 검증 중 원본 파일이 변경되었습니다.');
          }
          await ffmpeg.remux(job.filePath, optimized, {
            jobId: this.optimizingJobId,
            totalDurationMs: job.durationMs
          });

          if (this.deletingFiles.has(jobKey)) {
            await fs.rm(optimized, { force: true });
            continue;
          }
          if (!(await fileMatchesIdentity(job.filePath, sourceIdentity))) {
            throw codedError('SOURCE_CHANGED', '최적화 중 원본 파일이 변경되었습니다.');
          }

          const after = await statFile(optimized);
          if (this.deletingFiles.has(jobKey)) {
            await fs.rm(optimized, { force: true });
            continue;
          }
          // Only swap when the result looks sane, so a truncated remux cannot replace a
          // good recording.
          if (after && before && after.size > before.size * 0.5) {
            const expectedDurationMs = sourceContract.durationMs || job.durationMs;
            const expectedFrames = sourceContract.frameCount || 0;
            // Pin the remux output before decoding it. A same-directory rename keeps this
            // identity, so proving the swapped-in file is still that unchanged file
            // replaces a second full decode after the move.
            const optimizedIdentity = await fileIdentity(optimized);
            if (!optimizedIdentity) {
              throw codedError('INVALID_REPLACEMENT_FILE', '교체할 최적화 파일을 확인할 수 없습니다.');
            }
            await ffmpeg.validateMedia(optimized, {
              expectedDurationMs,
              expectedFrames,
              jobId: this.optimizingJobId
            });
            if (this.deletingFiles.has(jobKey)) {
              await fs.rm(optimized, { force: true });
              continue;
            }
            if (!(await fileMatchesIdentity(job.filePath, sourceIdentity))) {
              throw codedError('SOURCE_CHANGED', '최적화 결과를 교체하기 전에 원본 파일이 변경되었습니다.');
            }
            await replaceFileSafely(job.filePath, optimized, {
              move: this.moveFile,
              expectedOriginalIdentity: sourceIdentity,
              validate: async (filePath) => {
                if (this.deletingFiles.has(jobKey)) {
                  throw codedError('CANCELLED', '파일 삭제 요청으로 최적화를 중단했습니다.');
                }
                if (!(await fileMatchesIdentity(filePath, optimizedIdentity))) {
                  // Not provably the validated file (e.g. a copy fallback): decode it.
                  await ffmpeg.validateMedia(filePath, {
                    expectedDurationMs,
                    expectedFrames,
                    jobId: this.optimizingJobId
                  });
                }
                if (this.deletingFiles.has(jobKey)) {
                  throw codedError('CANCELLED', '파일 삭제 요청으로 최적화를 중단했습니다.');
                }
              }
            });
            const meta = this.metadata.get(job.filePath);
            if (meta) {
              const next = { ...meta, optimized: true, bytes: after.size };
              delete next.verifiedContract;
              await this.setMetadata(job.filePath, next);
            }
            this.emit('recording:optimize', { filePath: job.filePath, state: 'done' });
          } else {
            await fs.rm(optimized, { force: true });
            this.emit('recording:optimize', { filePath: job.filePath, state: 'skipped' });
          }
        } catch (error) {
          // If rollback itself failed, both the backup path and the replacement are left
          // intact for recovery. Otherwise the original is safely back in place.
          if (!error.backupPath) await fs.rm(optimized, { force: true });
          this.emit('recording:optimize', {
            filePath: job.filePath,
            state: 'failed',
            error: error?.message || String(error)
          });
        } finally {
          this.optimizingFilePath = null;
          this.optimizingFileKey = null;
          this.optimizingJobId = null;
        }
      }
    } finally {
      this.optimizing = false;
    }
  }

  async cancelAndDrainOptimizations({ timeoutMs = VERIFICATION_SHUTDOWN_TIMEOUT_MS } = {}) {
    this.optimizationCancelled = true;
    this.optimizeQueue.length = 0;
    await ffmpeg.cancelAll({ timeoutMs });
    if (!this.optimizeDrainPromise) return;
    let timer;
    await Promise.race([
      this.optimizeDrainPromise.catch(() => {}),
      new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, timeoutMs)); })
    ]);
    clearTimeout(timer);
  }

  toDto(filePath, stats, meta = {}) {
    const hasMetadata = meta && typeof meta === 'object' && Object.keys(meta).length > 0;
    // Descriptive legacy metadata is intentionally not ownership evidence.  Only a
    // current identity can authorize destructive operations such as trash/optimization.
    const managed = Boolean(normalizeStagedIdentity(meta?.fileIdentity));
    const extension = path.extname(filePath).slice(1).toLowerCase();
    const defaultStatus = !hasMetadata && extension === 'avi' ? 'unverified' : 'complete';
    return {
      filePath,
      managed,
      name: path.basename(filePath),
      size: stats?.size || 0,
      createdAt: (stats?.birthtime || stats?.mtime || new Date()).toISOString(),
      durationMs: meta.durationMs || 0,
      width: meta.width || null,
      height: meta.height || null,
      fps: meta.fps || null,
      requestedFps: meta.requestedFps || null,
      effectiveFps: meta.effectiveFps || null,
      capturedFrames: meta.capturedFrames || null,
      droppedFrames: meta.droppedFrames || 0,
      bitrateMbps: meta.bitrateMbps || null,
      sourceName: meta.sourceName || null,
      modeLabel: meta.modeLabel || null,
      format: meta.format || extension,
      status: managed ? (meta.status || defaultStatus) : 'unmanaged',
      partial: Boolean(meta.partial),
      failureReason: meta.failureReason || null,
      outcome: managed
        ? (meta.outcome || (defaultStatus === 'unverified' ? 'unverified' : 'exact'))
        : 'unmanaged',
      performanceWarning: meta.performanceWarning || null,
      qualityStatus: meta.qualityStatus || (meta.performanceDegraded ? 'degraded' : 'normal'),
      integrityStatus: meta.integrityStatus || (meta.partial ? 'partial' : 'complete'),
      conversionError: meta.conversionError || null,
      recovered: Boolean(meta.recovered)
    };
  }

  async list() {
    await paths.ensureRecordingDirs(this.settings.recordingsDir);
    const recordingsDir = this.settings.recordingsDir;

    let entries;
    try {
      entries = await fs.readdir(recordingsDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const files = entries
      .filter((entry) => entry.isFile() && RECORDING_EXTENSIONS.test(entry.name))
      .filter((entry) => !OPTIMIZING_FILE_PATTERN.test(entry.name))
      .map((entry) => path.join(recordingsDir, entry.name));

    let ownershipChanged = false;
    const recordings = await mapWithConcurrency(files, 12, async (filePath) => {
      const stats = await statFile(filePath);
      const owned = await this.metadataForFile(filePath, stats);
      if (owned.changed) ownershipChanged = true;
      return this.toDto(filePath, stats, owned.meta);
    });

    // Drop index entries whose files are gone so the index cannot grow without bound.
    const known = new Set(files.map(canonicalPathKey));
    let pruned = false;
    for (const filePath of [...this.metadata.keys()]) {
      const sameDirectory = path.dirname(path.resolve(filePath)).toLowerCase()
        === path.resolve(recordingsDir).toLowerCase();
      if (!known.has(canonicalPathKey(filePath)) && sameDirectory) {
        this.metadata.delete(filePath);
        pruned = true;
      }
    }
    if (pruned || ownershipChanged) {
      void this.saveIndex().catch(() => { this.indexDirty = true; });
    }

    return recordings.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  async thumbnail(filePath) {
    const stats = await statFile(filePath);
    if (!stats?.isFile()) return null;
    const workKey = recordingWorkKey(filePath);
    const cacheDir = path.join(paths.configDir(), 'recording-thumbnails');
    const key = crypto.createHash('sha256')
      .update(`${workKey}\0${stats.size}\0${stats.mtimeMs}`)
      .digest('hex');
    const output = path.join(cacheDir, `rp4-thumb-${key}.jpg`);
    await fs.mkdir(cacheDir, { recursive: true });
    if (this.thumbnailInflight.has(key)) return this.thumbnailInflight.get(key);

    const job = {
      filePath,
      workKey,
      jobId: `thumbnail:${crypto.randomUUID()}`,
      cancelled: false,
      started: false,
      settled: false,
      promise: null
    };
    if (!this.thumbnailJobs.has(workKey)) this.thumbnailJobs.set(workKey, new Set());
    this.thumbnailJobs.get(workKey).add(job);
    const task = this.thumbnailQueue.then(async () => {
      job.started = true;
      if (job.cancelled || this.deletingFiles.has(workKey)) {
        throw codedError('CANCELLED', '썸네일 생성을 취소했습니다.');
      }
      let buffer = await fs.readFile(output).catch(() => null);
      const valid = buffer && buffer.length >= 4 && buffer.length <= 2 * 1024 * 1024
        && buffer[0] === 0xff && buffer[1] === 0xd8
        && buffer[buffer.length - 2] === 0xff && buffer[buffer.length - 1] === 0xd9;
      if (!valid) {
        await fs.rm(output, { force: true });
        const temporary = `${output}.tmp-${crypto.randomUUID()}.jpg`;
        try {
          await ffmpeg.createThumbnail(filePath, temporary, { jobId: job.jobId });
          if (job.cancelled || this.deletingFiles.has(workKey)) {
            throw codedError('CANCELLED', '썸네일 생성을 취소했습니다.');
          }
          buffer = await fs.readFile(temporary);
          const generatedValid = buffer.length >= 4 && buffer.length <= 2 * 1024 * 1024
            && buffer[0] === 0xff && buffer[1] === 0xd8
            && buffer[buffer.length - 2] === 0xff && buffer[buffer.length - 1] === 0xd9;
          if (!generatedValid) throw new Error('생성된 영상 썸네일이 올바르지 않습니다.');
          await retryTransient(() => fs.rename(temporary, output));
        } finally {
          await fs.rm(temporary, { force: true }).catch(() => {});
        }
      }
      await fs.utimes(output, new Date(), new Date()).catch(() => {});
      await pruneThumbnailCache(cacheDir);
      return `data:image/jpeg;base64,${buffer.toString('base64')}`;
    });
    job.promise = task;
    this.thumbnailInflight.set(key, task);
    this.thumbnailQueue = task.catch(() => {});
    try {
      return await task;
    } finally {
      job.settled = true;
      this.thumbnailInflight.delete(key);
      const jobs = this.thumbnailJobs.get(workKey);
      jobs?.delete(job);
      if (jobs?.size === 0) this.thumbnailJobs.delete(workKey);
    }
  }

  async cancelThumbnail(filePath, { timeoutMs = VERIFICATION_SHUTDOWN_TIMEOUT_MS } = {}) {
    const workKey = recordingWorkKey(filePath);
    const jobs = [...(this.thumbnailJobs.get(workKey) || [])];
    for (const job of jobs) job.cancelled = true;
    const running = jobs.filter((job) => job.started && !job.settled);
    if (running.length === 0) return true;
    const results = await Promise.all(running.map(async (job) => {
      const [, drained] = await Promise.all([
        ffmpeg.cancel(job.jobId, { timeoutMs }),
        ffmpeg.waitForClose(job.promise.then(() => true, () => true), timeoutMs)
      ]);
      return drained !== false;
    }));
    return results.every(Boolean);
  }

  /** Moves a completed top-level recording to the OS recycle bin and prunes its metadata. */
  async trashRecording(filePath, { trash } = {}) {
    if (typeof filePath !== 'string' || typeof trash !== 'function') return false;
    const recordingsDir = await fs.realpath(path.resolve(this.settings.recordingsDir)).catch(() => null);
    const target = await fs.realpath(path.resolve(filePath)).catch(() => null);
    if (!recordingsDir || !target) return false;
    if (path.dirname(target).toLowerCase() !== recordingsDir.toLowerCase()
      || !RECORDING_EXTENSIONS.test(target)) return false;
    const targetStats = await statFile(target);
    if (!targetStats) return false;
    const managed = await this.metadataForFile(target, targetStats);
    if (managed.changed) {
      void this.saveIndex().catch(() => { this.indexDirty = true; });
    }
    const targetMeta = managed.meta;
    const targetIdentity = normalizeStagedIdentity(targetMeta.fileIdentity);
    if (!targetIdentity || !(await fileMatchesIdentity(target, targetIdentity))) return false;

    const previousMeta = targetMeta;
    const targetKey = recordingWorkKey(target);
    let deleted = false;
    this.deletingFiles.add(targetKey);
    try {
      this.optimizeQueue = this.optimizeQueue.filter((job) => (
        (job.key || recordingWorkKey(job.filePath)) !== targetKey
      ));
      const [verificationStopped, thumbnailStopped] = await Promise.all([
        this.cancelVerification(target),
        this.cancelThumbnail(target)
      ]);
      if (!verificationStopped || !thumbnailStopped) return false;

      if (this.optimizingFileKey === targetKey) {
        await ffmpeg.cancel(this.optimizingJobId, { timeoutMs: 5000 });
        const deadline = Date.now() + 5000;
        while (this.optimizingFileKey === targetKey && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (this.optimizingFileKey === targetKey) return false;
      }

      // Cancellation/thumbnail draining performs asynchronous work.  Do not send a
      // same-name replacement to the recycle bin if another program changed the file
      // while those tasks were stopping.
      if (!(await fileMatchesIdentity(target, targetIdentity))) {
        this.metadata.delete(target);
        void this.saveIndex().catch(() => { this.indexDirty = true; });
        return false;
      }
      await trash(target);
      deleted = true;
      this.metadata.delete(target);
      try {
        await this.saveIndex();
      } catch (error) {
        this.indexDirty = true;
        this.emit('app:notice', {
          level: 'warn',
          messageKey: 'deletedMetadataCleanupFailed',
          params: { error: error?.message || String(error) }
        });
      }
      this.emit('recordings:changed', { filePath: target, deleted: true });
      return true;
    } finally {
      this.deletingFiles.delete(targetKey);
      if (!deleted && previousMeta?.status === 'verifying' && await paths.pathExists(target)) {
        this.enqueueVerification(
          target,
          Number(previousMeta.durationMs) || 0,
          String(previousMeta.format || '').toLowerCase() === 'mp4',
          Boolean(previousMeta.hasSystemAudio || previousMeta.hasMic)
        );
      }
    }
  }

  saveScreenshot(payload = {}) {
    const job = this.performSaveScreenshot(payload);
    this.screenshotJobs.add(job);
    const release = () => this.screenshotJobs.delete(job);
    void job.then(release, release);
    return job;
  }

  async performSaveScreenshot(payload = {}) {
    const recordingsDir = this.settings.recordingsDir;
    const screenshotsDir = paths.screenshotsDirFor(recordingsDir);
    await paths.ensureRecordingDirs(recordingsDir);
    const buffer = toBoundedBuffer(payload.buffer, MAX_SCREENSHOT_BYTES);

    let format = null;
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
    ]))) {
      format = 'png';
    } else if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      format = 'jpg';
    } else if (buffer.length >= 12
      && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
      && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
      format = 'webp';
    }
    if (!format) throw new Error('지원하지 않는 스크린샷 형식입니다.');

    const filePath = await writeAtomicScreenshot(screenshotsDir, format, buffer);
    return { filePath, fileName: path.basename(filePath) };
  }

  /** Closes every open handle. Awaited during shutdown so nothing is left dangling. */
  async closeAllSessions() {
    if (this.shutdownAbandoned) {
      // Process exit releases descriptors. Awaiting a wedged disk/encoder chain here
      // would defeat the hard shutdown deadline; journals/temp files recover next boot.
      return 0;
    }
    const losslessIds = [...this.losslessSessions.keys()];
    await Promise.allSettled(losslessIds.map((sessionId) => this.stopLossless({
      sessionId,
      failureReason: '앱 종료 중 무압축 녹화를 마무리했습니다.'
    })));
    const sessions = [...this.sessions.entries()];
    this.sessions.clear();

    await Promise.allSettled(sessions.map(async ([, session]) => {
      session.acceptingWrites = false;
      await session.writeChain.catch(() => {});
      await this.closeSessionHandle(session);
    }));

    await Promise.allSettled([...this.finalizing.values()].map((entry) => entry.promise));
    await Promise.allSettled([...this.screenshotJobs]);
    await this.stopOwnerHeartbeat();
    await this.flushIndex().catch((error) => {
      this.emit('app:notice', {
        level: 'warn',
        messageKey: 'metadataFlushFailed',
        params: { error: error?.message || String(error) }
      });
    });

    return sessions.length + losslessIds.length;
  }

  /**
   * Finalizes every in-flight recording. Used when the window is closing so a take is
   * saved properly instead of being stranded in the app-owned temporary directory.
   */
  async finalizeAllSessions({ failureReason = null } = {}) {
    const ids = [...this.sessions.keys()];
    const losslessIds = [...this.losslessSessions.keys()];
    const saved = [];
    for (const sessionId of ids) {
      try {
        const result = await this.stop({ sessionId, failureReason });
        if (result) saved.push(result);
      } catch {
        // Best effort: the sweep on next launch recovers anything left behind.
      }
    }
    for (const sessionId of losslessIds) {
      try {
        const result = await this.stopLossless({ sessionId, failureReason });
        if (result) saved.push(result);
      } catch {
        // Raw frames and the recovery manifest remain in the owned temp folder.
      }
    }
    const finishing = [...this.finalizing.values()].map((entry) => entry.promise);
    const settled = await Promise.allSettled(finishing);
    for (const result of settled) {
      if (result.status === 'fulfilled' && result.value) saved.push(result.value);
    }
    return saved;
  }

  abandonForRecovery(failureReason = '앱 종료 제한 시간 초과') {
    this.shutdownAbandoned = true;
    for (const session of this.sessions.values()) {
      session.acceptingWrites = false;
      session.failed = session.failed || failureReason;
    }
    for (const session of this.losslessSessions.values()) {
      session.acceptingWrites = false;
      session.failed = session.failed || failureReason;
    }
    return this.sessions.size + this.losslessSessions.size + this.finalizing.size;
  }
}

module.exports = {
  RecordingManager,
  RECORDING_EXTENSIONS,
  timestamp,
  sanitizeName,
  containerFromMimeType,
  videoCodecFromMimeType,
  audioCodecFromMimeType,
  normalizeRecordingMeta,
  recoveryOriginalName,
  recordingWorkKey,
  uniquePath,
  commitFileNoClobber,
  commitStagedFileToUnique,
  moveFile,
  replaceFileSafely,
  openOwnedRegularFile,
  writeUniqueFile,
  writeAtomicScreenshot,
  toBoundedBuffer,
  pruneThumbnailCache,
  retryTransient,
  createLosslessTimeline,
  placeLosslessFrame,
  planLosslessTimeline,
  MAX_IPC_CHUNK_BYTES,
  MAX_SESSION_QUEUED_BYTES,
  MAX_SCREENSHOT_BYTES,
  MAX_LOSSLESS_FRAME_BYTES,
  MIN_LOSSLESS_FREE_BYTES_TO_START,
  MAX_INDEX_BYTES
};
