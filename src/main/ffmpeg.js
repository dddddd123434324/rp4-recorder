'use strict';

const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

// ffmpeg-static returns process.env.FFMPEG_BIN when it is set. A variable left behind by
// another tool would silently swap the bundled, tested binary for an unknown one.
delete process.env.FFMPEG_BIN;
const ffmpegStaticPath = require('ffmpeg-static');

/**
 * Inside a packaged app the binary lives in app.asar.unpacked (see `asarUnpack` in
 * package.json); ffmpeg-static still reports the in-archive path.
 */
function resolveExecutable() {
  if (!ffmpegStaticPath) return null;
  return String(ffmpegStaticPath).replace(
    `${path.sep}app.asar${path.sep}`,
    `${path.sep}app.asar.unpacked${path.sep}`
  );
}

const activeJobs = new Map();
const DEFAULT_CANCEL_TIMEOUT_MS = 5000;
const MIN_JOB_TIMEOUT_MS = 60 * 1000;
const DEFAULT_JOB_TIMEOUT_MS = 10 * 60 * 1000;
// RP4 accepts recordings up to 24 hours.  A two-hour absolute FFmpeg cutoff made valid
// long recordings fail validation/finalization on slower disks or CPUs.  The real safety
// guard is a no-progress watchdog below; this is only a generous upper bound for a job
// that continues to make observable progress.
const MAX_JOB_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
const PROGRESS_STALL_TIMEOUT_MS = 10 * 60 * 1000;
const PROGRESS_STALL_CHECK_MS = 30 * 1000;
const MIN_PROCESSING_BYTES_PER_SECOND = 2 * 1024 * 1024;

function resolveTimeoutMs(totalDurationMs = 0, timeoutMs, inputBytes = 0) {
  const explicit = Number(timeoutMs);
  if (Number.isFinite(explicit) && explicit > 0) {
    return Math.min(MAX_JOB_TIMEOUT_MS, Math.max(1, Math.round(explicit)));
  }
  const expected = Number(totalDurationMs);
  const bytes = Number(inputBytes);
  const durationBudget = Number.isFinite(expected) && expected > 0
    ? Math.round(expected * 4 + 2 * 60 * 1000)
    : DEFAULT_JOB_TIMEOUT_MS;
  const sizeBudget = Number.isFinite(bytes) && bytes > 0
    ? Math.round(bytes / MIN_PROCESSING_BYTES_PER_SECOND * 1000 + 30 * 1000)
    : 0;
  return Math.min(
    MAX_JOB_TIMEOUT_MS,
    Math.max(MIN_JOB_TIMEOUT_MS, durationBudget, sizeBudget)
  );
}

/**
 * `+faststart` makes the MP4/MOV muxer rewrite the whole file in its trailer to move the
 * moov atom to the front. FFmpeg emits no `-progress` record during that pass, so a fixed
 * no-progress window kills long recordings on slow disks right before they finish. Extend
 * the window by the time needed to copy the bytes already written at the minimum
 * processing rate. Jobs without faststart keep the fixed window.
 */
function usesFaststart(args = []) {
  return args.some((arg) => typeof arg === 'string' && /(^|\+)faststart\b/.test(arg));
}

function progressStallTimeoutMs(args = [], writtenBytes = 0) {
  const bytes = Number(writtenBytes);
  if (!usesFaststart(args) || !Number.isFinite(bytes) || bytes <= 0) {
    return PROGRESS_STALL_TIMEOUT_MS;
  }
  return Math.min(
    MAX_JOB_TIMEOUT_MS,
    PROGRESS_STALL_TIMEOUT_MS + Math.ceil(bytes / MIN_PROCESSING_BYTES_PER_SECOND * 1000)
  );
}

// Background work that must not compete with a recording's encoder for CPU and disk.
const BACKGROUND_JOB_PREFIXES = ['verify:', 'optimize:', 'thumbnail:', 'recover:'];

function isBackgroundJob(jobId) {
  return typeof jobId === 'string' && BACKGROUND_JOB_PREFIXES.some((prefix) => jobId.startsWith(prefix));
}

// Media in the recordings folder can be any file a user drops there. Inputs may only
// read local files or the stdin pipe, never fetch a URL that a crafted playlist names.
const INPUT_PROTOCOL_WHITELIST = 'file,pipe';

function withInputProtocolWhitelist(args) {
  const result = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '-i' && result[result.length - 2] !== '-protocol_whitelist') {
      result.push('-protocol_whitelist', INPUT_PROTOCOL_WHITELIST);
    }
    result.push(args[index]);
  }
  return result;
}

/*
 * FFmpeg is not tied to the app's lifetime: after a crash or a forced exit it can keep
 * writing a staging file that the next launch's recovery then touches. Each running job
 * is listed in a small journal in userData. At the next launch, a listed process that is
 * still alive is ended only if it is provably the same bundled FFmpeg binary and, where
 * the platform reports it, was started no later than the journal says. A reused process
 * id therefore never ends an unrelated program.
 */
const journalEntries = new Map();
let pidJournalPath = null;
let previousJournal = null;
let journalChain = Promise.resolve();
const MAX_JOURNAL_BYTES = 256 * 1024;
const REAP_START_TOLERANCE_MS = 5000;

function scheduleJournalWrite() {
  if (!pidJournalPath) return journalChain;
  const target = pidJournalPath;
  const body = JSON.stringify({
    version: 1,
    ownerPid: process.pid,
    executable: resolveExecutable(),
    processes: [...journalEntries.values()]
  });
  journalChain = journalChain.then(async () => {
    const tmp = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, body, { encoding: 'utf8', flag: 'wx' });
      await fs.rename(tmp, target);
    } catch {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }).catch(() => {});
  return journalChain;
}

/** Reads the last run's journal, then starts journaling this run's jobs to the same file. */
async function initPidJournal(filePath) {
  previousJournal = null;
  try {
    const stats = await fs.stat(filePath);
    if (stats.isFile() && stats.size <= MAX_JOURNAL_BYTES) {
      previousJournal = JSON.parse(await fs.readFile(filePath, 'utf8'));
    }
  } catch {
    previousJournal = null;
  }
  pidJournalPath = filePath;
  await scheduleJournalWrite();
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function execFileText(file, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 },
      (error, stdout) => resolve(error ? null : String(stdout || '')));
  });
}

/** Executable path and start time of a process, or nulls where the platform can't say. */
async function inspectProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { executablePath: null, createdAtMs: null };
  if (process.platform === 'win32') {
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; `
      + 'if ($p) { [pscustomobject]@{ path = $p.ExecutablePath; '
      + "created = $p.CreationDate.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress }";
    const text = await execFileText('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    try {
      const parsed = JSON.parse(text || 'null');
      const createdAtMs = Date.parse(parsed?.created);
      return {
        executablePath: typeof parsed?.path === 'string' ? parsed.path : null,
        createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : null
      };
    } catch {
      return { executablePath: null, createdAtMs: null };
    }
  }
  if (process.platform === 'linux') {
    const executablePath = await fs.readlink(`/proc/${pid}/exe`).catch(() => null);
    let createdAtMs = null;
    try {
      const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const startTicks = Number(fields[19]);
      const btimeLine = (await fs.readFile('/proc/stat', 'utf8')).split('\n').find((line) => line.startsWith('btime '));
      const btime = Number(btimeLine?.split(' ')[1]);
      if (Number.isFinite(startTicks) && Number.isFinite(btime)) createdAtMs = (btime + startTicks / 100) * 1000;
    } catch {
      createdAtMs = null;
    }
    return { executablePath, createdAtMs };
  }
  const text = await execFileText('ps', ['-o', 'comm=', '-p', String(pid)]);
  return { executablePath: text ? text.trim() || null : null, createdAtMs: null };
}

function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}

/** Ends FFmpeg processes the previous run left behind. Returns how many were ended. */
async function reapOrphanedProcesses({ journal = previousJournal, inspect = inspectProcess } = {}) {
  previousJournal = null;
  if (!journal || typeof journal !== 'object' || !Array.isArray(journal.processes)) return 0;
  const executable = resolveExecutable();
  // The journal's binary must be this app's binary; anything else is left alone.
  if (!samePath(journal.executable, executable)) return 0;
  if (journal.ownerPid !== process.pid && processAlive(journal.ownerPid)) {
    // Its owner may still be running (single-instance lock aside, e.g. a dev run).
    const owner = await inspect(journal.ownerPid);
    if (owner.executablePath && owner.executablePath === process.execPath) return 0;
  }
  let ended = 0;
  for (const entry of journal.processes.slice(0, 256)) {
    const pid = Number(entry?.pid);
    const startedAt = Number(entry?.startedAt);
    if (!processAlive(pid) || pid === process.pid || !Number.isFinite(startedAt)) continue;
    const info = await inspect(pid);
    if (!samePath(info.executablePath, executable)) continue;
    if (info.createdAtMs != null && info.createdAtMs > startedAt + REAP_START_TOLERANCE_MS) continue;
    try {
      process.kill(pid, 'SIGKILL');
      ended += 1;
    } catch {
      // Already gone or not ours to end.
    }
  }
  return ended;
}

function lowerProcessPriority(pid) {
  if (!pid) return;
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Not fatal: the job still runs at normal priority.
  }
}

function timeoutError(timeoutMs, { stalled = false } = {}) {
  const error = new Error(stalled
    ? `FFmpeg 작업 진행이 ${Math.ceil(timeoutMs / 1000)}초 동안 멈췄습니다.`
    : `FFmpeg 작업이 시간 제한(${Math.ceil(timeoutMs / 1000)}초)을 초과했습니다.`);
  error.code = 'TIMEOUT';
  return error;
}

function parseProgress(text) {
  const result = {};
  for (const line of text.split(/\r?\n/)) {
    const index = line.indexOf('=');
    if (index <= 0) continue;
    result[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return result;
}

/** Writes one buffer and resolves once the stream has accepted it (honours backpressure). */
function writeToStream(stream, buffer) {
  return new Promise((resolve, reject) => {
    if (!stream || stream.destroyed || stream.writableEnded) {
      reject(new Error('FFmpeg 입력 스트림이 닫혔습니다.'));
      return;
    }
    stream.write(buffer, (error) => (error ? reject(error) : resolve()));
  });
}

/**
 * Runs ffmpeg. Reports progress when `totalDurationMs` is known and calls `onProgress`
 * with a 0..1 ratio. The returned promise rejects with `code === 'CANCELLED'` when the
 * job is cancelled through `cancel()`.
 */
function run(args, {
  onProgress,
  totalDurationMs = 0,
  jobId,
  captureProgress = false,
  timeoutMs,
  inputBytes = 0,
  feedStdin = null
} = {}) {
  const executable = resolveExecutable();
  if (!executable) {
    return Promise.reject(new Error('FFmpeg 실행 파일을 찾을 수 없습니다.'));
  }

  const id = jobId || crypto.randomUUID();
  if (activeJobs.has(id)) {
    const error = new Error('같은 FFmpeg 작업 ID가 이미 실행 중입니다.');
    error.code = 'DUPLICATE_JOB_ID';
    return Promise.reject(error);
  }
  // Errors only: info-level stderr used to fill the 8 KB tail kept for error messages.
  const fullArgs = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-nostats', '-progress', 'pipe:1',
    ...withInputProtocolWhitelist(args)
  ];
  const effectiveTimeoutMs = resolveTimeoutMs(totalDurationMs, timeoutMs, inputBytes);

  return new Promise((resolve, reject) => {
    const child = spawn(executable, fullArgs, {
      windowsHide: true,
      stdio: [typeof feedStdin === 'function' ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });
    if (isBackgroundJob(jobId)) lowerProcessPriority(child.pid);
    if (child.pid) {
      journalEntries.set(id, { pid: child.pid, startedAt: Date.now() });
      void scheduleJournalWrite();
    }

    let cancelled = false;
    let timedOut = false;
    let stalled = false;
    let timeout = null;
    let stallTimer = null;
    let resolveClosed;
    const closed = new Promise((done) => { resolveClosed = done; });
    const job = {
      cancel: () => {
        if (timedOut || stalled) return;
        cancelled = true;
        child.kill('SIGKILL');
      },
      closed
    };
    activeJobs.set(id, job);

    let stderr = '';
    let stdoutBuffer = '';
    let finalProgress = {};
    let lastProgressAt = Date.now();
    let lastProgressSignature = '';
    let writtenBytes = 0;
    let stallTimeoutMs = PROGRESS_STALL_TIMEOUT_MS;
    let feedError = null;

    const markProgress = (fields) => {
      // A repeating `progress=continue` record alone is not useful: only changed output
      // time/frame/byte values demonstrate that FFmpeg is still doing work.
      const signature = [
        fields.frame,
        fields.out_time_us ?? fields.out_time_ms,
        fields.total_size
      ].join('|');
      if (signature && signature !== '||' && signature !== lastProgressSignature) {
        lastProgressSignature = signature;
        lastProgressAt = Date.now();
      }
      const totalSize = Number(fields.total_size);
      if (Number.isFinite(totalSize) && totalSize > writtenBytes) {
        writtenBytes = totalSize;
        stallTimeoutMs = progressStallTimeoutMs(args, writtenBytes);
      }
    };
    const clearTimers = () => {
      clearTimeout(timeout);
      clearInterval(stallTimer);
    };
    const unregister = () => {
      if (activeJobs.get(id) === job) activeJobs.delete(id);
      if (journalEntries.get(id)?.pid === child.pid && journalEntries.delete(id)) {
        void scheduleJournalWrite();
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      const blocks = stdoutBuffer.split(/(?<=progress=\w+\r?\n)/);
      stdoutBuffer = blocks.pop() || '';

      for (const block of blocks) {
        const fields = parseProgress(block);
        finalProgress = { ...finalProgress, ...fields };
        markProgress(fields);
        if (!onProgress) continue;
        const microseconds = Number(fields.out_time_us ?? fields.out_time_ms);
        if (!Number.isFinite(microseconds) || totalDurationMs <= 0) continue;
        const ratio = microseconds / 1000 / totalDurationMs;
        onProgress(Math.max(0, Math.min(1, ratio)));
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      // Keep only the tail: ffmpeg can emit a lot and we only need the failure reason.
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });

    if (typeof feedStdin === 'function' && child.stdin) {
      // EPIPE after FFmpeg exits (or is killed) surfaces through the feeder's promise.
      child.stdin.on('error', () => {});
      Promise.resolve()
        .then(() => feedStdin(child.stdin))
        .then(() => { child.stdin.end(); })
        .catch((error) => {
          feedError = error || new Error('FFmpeg 입력 전송에 실패했습니다.');
          child.stdin.destroy();
          child.kill('SIGKILL');
        });
    }

    timeout = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, effectiveTimeoutMs);
    stallTimer = setInterval(() => {
      if (Date.now() - lastProgressAt <= stallTimeoutMs) return;
      stalled = true;
      child.kill('SIGKILL');
    }, PROGRESS_STALL_CHECK_MS);

    child.on('error', (error) => {
      clearTimers();
      unregister();
      resolveClosed();
      reject(timedOut
        ? timeoutError(effectiveTimeoutMs)
        : stalled ? timeoutError(stallTimeoutMs, { stalled: true }) : error);
    });

    child.on('close', (code) => {
      clearTimers();
      unregister();
      resolveClosed();
      if (captureProgress && stdoutBuffer.trim()) {
        const fields = parseProgress(stdoutBuffer);
        finalProgress = { ...finalProgress, ...fields };
        markProgress(fields);
        stdoutBuffer = '';
      }
      if (timedOut) {
        reject(timeoutError(effectiveTimeoutMs));
        return;
      }
      if (stalled) {
        reject(timeoutError(stallTimeoutMs, { stalled: true }));
        return;
      }
      if (cancelled) {
        const error = new Error('작업이 취소되었습니다.');
        error.code = 'CANCELLED';
        reject(error);
        return;
      }
      if (feedError && code !== 0) {
        reject(new Error(stderr.trim() || feedError.message || String(feedError), { cause: feedError }));
        return;
      }
      if (feedError) {
        reject(feedError);
        return;
      }
      if (code === 0) {
        if (onProgress) onProgress(1);
        resolve({ progress: finalProgress });
        return;
      }
      reject(new Error(stderr.trim() || `FFmpeg가 코드 ${code}로 종료되었습니다.`));
    });
  });
}

function waitForClose(promise, timeoutMs = DEFAULT_CANCEL_TIMEOUT_MS) {
  if (!(timeoutMs > 0)) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); })
  ]).finally(() => clearTimeout(timer));
}

function cancel(jobId, { timeoutMs = DEFAULT_CANCEL_TIMEOUT_MS } = {}) {
  const job = activeJobs.get(jobId);
  if (!job) return Promise.resolve(false);
  job.cancel();
  return waitForClose(job.closed.then(() => true), timeoutMs);
}

async function cancelAll({ timeoutMs = DEFAULT_CANCEL_TIMEOUT_MS } = {}) {
  const jobs = [...activeJobs.values()];
  for (const job of jobs) {
    job.cancel();
  }
  const closed = await waitForClose(Promise.allSettled(jobs.map((job) => job.closed)), timeoutMs);
  return closed !== false;
}

function hasActiveJobs() {
  return activeJobs.size > 0;
}

/**
 * Decodes the primary video and every audio stream end-to-end. Optional expectations
 * prevent a truncated-but-parseable file from being accepted as a complete recording.
 */
async function validateMedia(inputPath, {
  expectedDurationMs = 0,
  expectedFrames = 0,
  requireAudio = false,
  minDurationRatio = 0.95,
  maxDurationRatio = 0,
  minFrameRatio = 0.95,
  jobId,
  timeoutMs
} = {}) {
  const inputBytes = await fs.stat(inputPath).then((stats) => stats.size, () => 0);
  const result = await run([
    '-v', 'error',
    '-i', inputPath,
    '-map', '0:v:0',
    '-map', requireAudio ? '0:a:0' : '0:a?',
    '-f', 'null',
    '-'
  ], {
    captureProgress: true,
    jobId,
    totalDurationMs: expectedDurationMs,
    timeoutMs,
    inputBytes
  });

  const progress = result?.progress || {};
  const frameCount = Number(progress.frame);
  const microseconds = Number(progress.out_time_us ?? progress.out_time_ms);
  const durationMs = Number.isFinite(microseconds) ? microseconds / 1000 : 0;
  const durationFloor = Math.max(0, Number(expectedDurationMs))
    * Math.max(0.5, Math.min(1, Number(minDurationRatio) || 0.95));
  const frameFloor = Math.max(0, Number(expectedFrames))
    * Math.max(0.5, Math.min(1, Number(minFrameRatio) || 0.95));
  const finalFrameAllowanceMs = expectedFrames > 0
    ? Math.max(1, Number(expectedDurationMs) / Number(expectedFrames) * 1.1)
    : 0;

  if (durationFloor > 0 && durationMs + finalFrameAllowanceMs < durationFloor) {
    throw new Error(
      `검증된 미디어 길이가 예상보다 짧습니다. (${Math.round(durationMs)}ms / ${Math.round(expectedDurationMs)}ms)`
    );
  }
  const suppliedMaxDurationRatio = Number(maxDurationRatio);
  const durationCeiling = suppliedMaxDurationRatio > 0
    ? Math.max(0, Number(expectedDurationMs)) * Math.max(1, suppliedMaxDurationRatio)
    : 0;
  if (durationCeiling > 0 && durationMs > durationCeiling + finalFrameAllowanceMs) {
    throw new Error(
      `검증된 미디어 길이가 예상보다 깁니다. (${Math.round(durationMs)}ms / ${Math.round(expectedDurationMs)}ms)`
    );
  }
  if (frameFloor > 0 && (!Number.isFinite(frameCount) || frameCount < frameFloor)) {
    throw new Error(
      `검증된 영상 프레임 수가 예상보다 적습니다. (${frameCount || 0} / ${Math.round(expectedFrames)})`
    );
  }
  return { durationMs, frameCount: Number.isFinite(frameCount) ? frameCount : 0 };
}

async function createThumbnail(inputPath, outputPath, { jobId, timeoutMs } = {}) {
  const extract = (seek) => run([
    '-y', '-ss', seek, '-i', inputPath, '-frames:v', '1',
    '-vf', 'scale=112:64:force_original_aspect_ratio=decrease,pad=112:64:(ow-iw)/2:(oh-ih)/2',
    '-q:v', '4', outputPath
  ], { jobId, timeoutMs });
  await fs.rm(outputPath, { force: true });
  try {
    await extract('0.2');
  } catch (firstError) {
    await fs.rm(outputPath, { force: true });
    if (firstError?.code === 'CANCELLED') throw firstError;
    try {
      await extract('0');
    } catch (error) {
      await fs.rm(outputPath, { force: true });
      throw error;
    }
  }
}

/**
 * Stream-copy remux. No re-encoding, so this is I/O bound (measured ~75 ms for 11.5 MB)
 * rather than the minutes a libx264 pass costs.
 */
function remuxArguments(inputPath, outputPath, { requireAudio = false } = {}) {
  const args = [
    '-y',
    '-fflags', '+genpts',
    '-i', inputPath,
    '-map', '0:v:0',
    '-map', requireAudio ? '0:a:0' : '0:a?',
    '-c', 'copy'
  ];
  // `faststart` rewrites the MP4/MOV moov atom. It is not a Matroska/WebM
  // option and can make otherwise recoverable non-MP4 recordings fail remuxing.
  if (path.extname(outputPath).toLowerCase() === '.mp4') {
    args.push('-movflags', '+faststart');
  }
  args.push(outputPath);
  return args;
}

async function remux(inputPath, outputPath, {
  jobId, onProgress, totalDurationMs, timeoutMs, requireAudio = false
} = {}) {
  await fs.rm(outputPath, { force: true });
  const inputBytes = await fs.stat(inputPath).then((stats) => stats.size, () => 0);
  await run(remuxArguments(inputPath, outputPath, { requireAudio }), {
    jobId, onProgress, totalDurationMs, timeoutMs, inputBytes
  });
}

/** Joins complete rolling MediaRecorder epochs without re-encoding. */
async function concatSegments(inputPaths, outputPath, options = {}) {
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new Error('결합할 클립 세그먼트가 없습니다.');
  }
  const listPath = `${outputPath}.concat-${crypto.randomUUID()}.txt`;
  const escapePath = (value) => String(value).replace(/'/g, "'\\''");
  // A segment whose tail overlaps the next one is cut at its outpoint. Cutting a tail
  // needs no keyframe, so stream copy stays exact to the packet.
  const outpoints = Array.isArray(options.outpointsMs) ? options.outpointsMs : [];
  const manifest = inputPaths.map((inputPath, index) => {
    const line = `file '${escapePath(inputPath)}'`;
    const outpointMs = Number(outpoints[index]);
    const last = index === inputPaths.length - 1;
    return !last && Number.isFinite(outpointMs) && outpointMs > 0
      ? `${line}\noutpoint ${(outpointMs / 1000).toFixed(3)}`
      : line;
  }).join('\n');
  await fs.writeFile(listPath, manifest, 'utf8');
  await fs.rm(outputPath, { force: true });
  try {
    const args = [
      '-y',
      // +genpts is an input flag; after -i it applied to the output and had no effect.
      '-fflags', '+genpts',
      '-f', 'concat',
      '-safe', '0',
      '-i', listPath,
      '-map', '0:v:0',
      '-map', options.requireAudio ? '0:a:0' : '0:a?',
      '-c', 'copy'
    ];
    if (path.extname(outputPath).toLowerCase() === '.mp4') {
      args.push('-movflags', '+faststart');
    }
    args.push(outputPath);
    await run(args, {
      jobId: options.jobId,
      onProgress: options.onProgress,
      totalDurationMs: options.totalDurationMs,
      timeoutMs: options.timeoutMs
    });
  } finally {
    await fs.rm(listPath, { force: true }).catch(() => {});
  }
}

/** Keeps H.264 lossless while converting Opus audio to MP4-compatible AAC. */
async function remuxH264ToMp4(inputPath, outputPath, options = {}) {
  const audioBitrateKbps = Math.max(64, Math.min(320, Number(options.audioBitrateKbps) || 192));
  await fs.rm(outputPath, { force: true });
  await run([
    '-y',
    '-fflags', '+genpts',
    '-i', inputPath,
    '-map', '0:v:0',
    '-map', options.requireAudio ? '0:a:0' : '0:a?',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', `${audioBitrateKbps}k`,
    '-movflags', '+faststart',
    outputPath
  ], {
    jobId: options.jobId,
    onProgress: options.onProgress,
    totalDurationMs: options.totalDurationMs,
    timeoutMs: options.timeoutMs
  });
}

/**
 * MediaRecorder WebM/fragmented MP4 has no Duration and no Cues, so `-sseof` makes FFmpeg
 * guess the end from the bitrate. On a buffer whose bitrate varies, that guess can start a
 * "recent" clip seconds or minutes early and leak older footage. Measure the real end by a
 * fast stream-copy demux of the video track, then seek forward from the start instead.
 */
async function measureStreamEndMs(inputPath, { frameMs = 1000 / 30, jobId, timeoutMs } = {}) {
  try {
    const result = await run([
      '-i', inputPath,
      '-map', '0:v:0',
      '-map', '0:a?',
      '-c', 'copy',
      '-f', 'null',
      '-'
    ], { captureProgress: true, jobId, timeoutMs });
    const microseconds = Number(result?.progress?.out_time_us ?? result?.progress?.out_time_ms);
    if (!Number.isFinite(microseconds) || microseconds <= 0) return 0;
    // out_time is where the last packet starts. Add one frame so the window ends where
    // that frame ends; erring late only shortens the clip, never reaches further back.
    const margin = Math.max(1, Math.min(250, Number(frameMs) || 1000 / 30));
    return microseconds / 1000 + margin;
  } catch (error) {
    if (error?.code === 'CANCELLED') throw error;
    return 0;
  }
}

/** Input-side seek arguments for "the last N seconds, ending endOffset before the end". */
async function recentSeekArgs(inputPath, durationMs, endOffsetMs, {
  fps, knownEndMs, jobId, timeoutMs
} = {}) {
  const windowMs = Math.max(0, Number(durationMs) || 0) + Math.max(0, Number(endOffsetMs) || 0);
  const frameMs = Number(fps) > 0 ? 1000 / Math.max(1, Math.min(240, Number(fps))) : undefined;
  const endMs = Number(knownEndMs) > 0
    ? Number(knownEndMs)
    : await measureStreamEndMs(inputPath, { frameMs, jobId, timeoutMs });
  if (endMs > 0) return ['-ss', (Math.max(0, endMs - windowMs) / 1000).toFixed(3)];
  return ['-sseof', `-${(windowMs / 1000).toFixed(3)}`];
}

/** Extracts the most recent interval from one complete MediaRecorder stream. */
async function trimRecent(inputPath, outputPath, {
  durationMs,
  endOffsetMs = 0,
  jobId,
  onProgress,
  timeoutMs,
  requireAudio = false
} = {}) {
  const seconds = Math.max(0.1, Number(durationMs) / 1000 || 0.1);
  const seekArgs = await recentSeekArgs(inputPath, seconds * 1000, endOffsetMs, {
    jobId, timeoutMs
  });
  const args = [
    '-y',
    ...seekArgs,
    '-fflags', '+genpts',
    '-i', inputPath,
    '-t', seconds.toFixed(3),
    '-map', '0:v:0',
    '-map', requireAudio ? '0:a:0' : '0:a?',
    '-c', 'copy',
    '-avoid_negative_ts', 'make_zero'
  ];
  if (path.extname(outputPath).toLowerCase() === '.mp4') {
    args.push('-movflags', '+faststart');
  }
  args.push(outputPath);
  await fs.rm(outputPath, { force: true });
  await run(args, {
    jobId, onProgress, totalDurationMs: durationMs, timeoutMs
  });
}

/**
 * Extracts a recent H.264 interval into MP4. The video remains a stream copy while audio
 * is normalized to AAC, since MediaRecorder fallbacks commonly pair H.264 with Opus and
 * that combination is not reliably playable in an MP4 container.
 */
async function trimRecentToMp4(inputPath, outputPath, options = {}) {
  const durationMs = Math.max(100, Number(options.durationMs) || 100);
  const seconds = durationMs / 1000;
  const audioBitrateKbps = Math.max(64, Math.min(320, Number(options.audioBitrateKbps) || 192));

  const seekArgs = await recentSeekArgs(inputPath, durationMs, options.endOffsetMs, {
    jobId: options.jobId, timeoutMs: options.timeoutMs
  });
  await fs.rm(outputPath, { force: true });
  await run([
    '-y',
    ...seekArgs,
    '-fflags', '+genpts',
    '-i', inputPath,
    '-t', seconds.toFixed(3),
    '-map', '0:v:0',
    '-map', options.requireAudio ? '0:a:0' : '0:a?',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', `${audioBitrateKbps}k`,
    '-avoid_negative_ts', 'make_zero',
    '-movflags', '+faststart',
    outputPath
  ], {
    jobId: options.jobId,
    onProgress: options.onProgress,
    totalDurationMs: durationMs,
    timeoutMs: options.timeoutMs
  });
}

/**
 * Extracts an exact recent interval by decoding through the boundary and re-encoding it.
 * Stream-copy clipping can begin at the preceding keyframe and leak footage older than the
 * requested interval, so it is deliberately not used for user-visible Clip Mode.
 */
async function trimRecentPrecisely(inputPath, outputPath, options = {}) {
  const durationMs = Math.max(1, Number(options.durationMs) || 1);
  const seconds = durationMs / 1000;
  const extension = path.extname(outputPath).toLowerCase();
  const fps = Math.max(1, Math.min(240, Number(options.fps) || 60));
  const bitrateMbps = Math.max(1, Number(options.bitrateMbps) || 10);
  const audioBitrateKbps = Math.max(64, Math.min(320, Number(options.audioBitrateKbps) || 192));
  const preset = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium']
    .includes(options.encoderPreset) ? options.encoderPreset : 'veryfast';
  const webm = extension === '.webm';

  const seekArgs = await recentSeekArgs(inputPath, durationMs, options.endOffsetMs, {
    fps, knownEndMs: options.knownEndMs, jobId: options.jobId, timeoutMs: options.timeoutMs
  });
  await fs.rm(outputPath, { force: true });
  await run([
    '-y',
    ...seekArgs,
    '-i', inputPath,
    '-t', seconds.toFixed(3),
    '-map', '0:v:0',
    '-map', options.requireAudio ? '0:a:0' : '0:a:0?',
    '-vf', `fps=${fps},pad=ceil(iw/2)*2:ceil(ih/2)*2`,
    '-c:v', webm ? 'libvpx-vp9' : 'libx264',
    ...(webm ? ['-b:v', `${bitrateMbps}M`, '-row-mt', '1'] : [
      '-preset', preset,
      '-b:v', `${bitrateMbps}M`,
      '-pix_fmt', 'yuv420p'
    ]),
    '-c:a', webm ? 'libopus' : 'aac',
    '-b:a', `${audioBitrateKbps}k`,
    ...(webm ? [] : ['-movflags', '+faststart']),
    outputPath
  ], {
    jobId: options.jobId,
    onProgress: options.onProgress,
    totalDurationMs: durationMs,
    timeoutMs: options.timeoutMs
  });
}

/**
 * Full software re-encode. Only reached when the recorder could not produce H.264 at
 * all, so it is a compatibility fallback rather than part of the normal path.
 */
async function transcodeToMp4(inputPath, outputPath, options = {}) {
  const fps = Math.max(1, Math.min(240, Number(options.fps) || 60));
  const bitrateMbps = Math.max(1, Number(options.bitrateMbps) || 10);
  const audioBitrateKbps = Math.max(64, Math.min(320, Number(options.audioBitrateKbps) || 192));
  const preset = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium']
    .includes(options.encoderPreset) ? options.encoderPreset : 'veryfast';

  const inputArgs = [];
  const recentDurationMs = Number(options.recentDurationMs);
  const recentEndOffsetMs = Math.max(0, Number(options.recentEndOffsetMs) || 0);
  if (Number.isFinite(recentDurationMs) && recentDurationMs > 0) {
    inputArgs.push(...await recentSeekArgs(inputPath, recentDurationMs, recentEndOffsetMs, {
      fps, jobId: options.jobId, timeoutMs: options.timeoutMs
    }));
  }

  await fs.rm(outputPath, { force: true });
  await run([
    '-y',
    ...inputArgs,
    '-i', inputPath,
    ...(recentDurationMs > 0 ? ['-t', (recentDurationMs / 1000).toFixed(3)] : []),
    '-map', '0:v:0',
    '-map', options.requireAudio ? '0:a:0' : '0:a?',
    '-vf', `fps=${fps},pad=ceil(iw/2)*2:ceil(ih/2)*2`,
    '-c:v', 'libx264',
    '-preset', preset,
    '-b:v', `${bitrateMbps}M`,
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', `${audioBitrateKbps}k`,
    '-movflags', '+faststart',
    outputPath
  ], {
    jobId: options.jobId,
    onProgress: options.onProgress,
    totalDurationMs: recentDurationMs > 0 ? recentDurationMs : options.totalDurationMs,
    timeoutMs: options.timeoutMs
  });
}

module.exports = {
  withInputProtocolWhitelist,
  measureStreamEndMs,
  resolveExecutable,
  DEFAULT_CANCEL_TIMEOUT_MS,
  MIN_JOB_TIMEOUT_MS,
  DEFAULT_JOB_TIMEOUT_MS,
  MAX_JOB_TIMEOUT_MS,
  PROGRESS_STALL_TIMEOUT_MS,
  MIN_PROCESSING_BYTES_PER_SECOND,
  resolveTimeoutMs,
  progressStallTimeoutMs,
  isBackgroundJob,
  writeToStream,
  waitForClose,
  run,
  cancel,
  cancelAll,
  hasActiveJobs,
  initPidJournal,
  reapOrphanedProcesses,
  inspectProcess,
  validateMedia,
  createThumbnail,
  remuxArguments,
  remux,
  concatSegments,
  remuxH264ToMp4,
  trimRecent,
  trimRecentToMp4,
  trimRecentPrecisely,
  transcodeToMp4
};
