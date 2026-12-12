#!/usr/bin/env electron
'use strict';

/*
 * End-to-end test for the recording pipeline.
 *
 * Runs the real main-process modules against a temporary userData/recordings sandbox and
 * drives them with genuine MediaRecorder output from a hidden renderer. The headline
 * assertion is that stopping a recording completes almost instantly, because the file is
 * written in its final container rather than converted afterwards.
 *
 * Usage: npm run test:integration
 */

const { app, BrowserWindow } = require('electron');
const { execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ffmpegStatic = require('ffmpeg-static');
const ffmpeg = require('../src/main/ffmpeg');

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'rp4-itest-'));
const USER_DATA = path.join(SANDBOX, 'userData');
const RECORDINGS = path.join(SANDBOX, 'recordings');
fs.mkdirSync(USER_DATA, { recursive: true });

// Redirect every app path before the modules read it, so the test never touches the real
// configuration or recordings folder.
app.setPath('userData', USER_DATA);

const results = [];
let failures = 0;

function check(name, passed, detail = '') {
  results.push({ name, passed, detail });
  if (!passed) failures += 1;
  process.stdout.write(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}\n`);
}

function ffprobe(file) {
  return new Promise((resolve) => {
    execFile(
      ffmpegStatic,
      ['-hide_banner', '-i', file],
      { windowsHide: true, maxBuffer: 1024 * 1024 * 8 },
      (_error, _stdout, stderr) => {
        const text = String(stderr || '');
        const duration = /Duration:\s*(\d+):(\d+):(\d+\.\d+)/.exec(text);
        const start = /start:\s*(-?\d+\.\d+)/.exec(text);
        const video = /Stream #\d+:\d+.*Video:\s*([a-z0-9]+).*?(\d{2,5})x(\d{2,5})/i.exec(text);
        const audio = /Stream #\d+:\d+.*Audio:\s*([a-z0-9_]+)/i.exec(text);
        resolve({
          raw: text,
          // ffmpeg names the MP4 demuxer "mov,mp4,m4a,3gp,3g2,mj2", so keep the whole list.
          container: /Input #0,\s*([^\n]+?),\s*from/.exec(text)?.[1] || null,
          durationSec: duration
            ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])
            : null,
          startSec: start ? Number(start[1]) : null,
          codec: video?.[1] || null,
          audioCodec: audio?.[1] || null,
          width: video ? Number(video[2]) : null,
          height: video ? Number(video[3]) : null
        });
      }
    );
  });
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegStatic, ['-hide_banner', '-y', ...args], {
      windowsHide: true,
      maxBuffer: 1024 * 1024 * 8
    }, (error, _stdout, stderr) => {
      if (error) {
        reject(new Error(String(stderr || error.message)));
        return;
      }
      resolve();
    });
  });
}

/** Records a short clip in the renderer and returns the chunks as base64 strings. */
async function recordChunks(win, { seconds = 5, timeslice = 1000 }) {
  const summary = await win.webContents.executeJavaScript(`
    (async () => {
      const MIME = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1', 'video/mp4']
        .find((m) => MediaRecorder.isTypeSupported(m));
      if (!MIME) return JSON.stringify({ error: 'no mp4 support' });

      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const ctx = canvas.getContext('2d', { alpha: false });
      let n = 0;
      const iv = setInterval(() => {
        n += 1;
        ctx.fillStyle = 'hsl(' + (n * 11 % 360) + ',80%,45%)';
        ctx.fillRect(0, 0, 1280, 720);
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 64px sans-serif';
        ctx.fillText('frame ' + n, 40, 120);
      }, 33);

      const stream = canvas.captureStream(30);
      const chunks = [];
      const rec = new MediaRecorder(stream, { mimeType: MIME, videoBitsPerSecond: 4000000 });
      rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      const stopped = new Promise((r) => { rec.onstop = r; });
      rec.start(${timeslice});
      await new Promise((r) => setTimeout(r, ${seconds * 1000}));
      rec.stop();
      await stopped;
      clearInterval(iv);
      stream.getTracks().forEach((t) => t.stop());

      window.__rp4chunks = chunks;
      window.__rp4take = async (i) => {
        const u8 = new Uint8Array(await chunks[i].arrayBuffer());
        let s = ''; const CH = 0x8000;
        for (let o = 0; o < u8.length; o += CH) s += String.fromCharCode.apply(null, u8.subarray(o, o + CH));
        return btoa(s);
      };
      return JSON.stringify({ mime: rec.mimeType || MIME, count: chunks.length, sizes: chunks.map((c) => c.size) });
    })()
  `);

  const info = JSON.parse(summary);
  if (info.error) throw new Error(info.error);

  const buffers = [];
  for (let i = 0; i < info.count; i += 1) {
    const b64 = await win.webContents.executeJavaScript(`window.__rp4take(${i})`);
    buffers.push(Buffer.from(b64, 'base64'));
  }
  return { mime: info.mime, sizes: info.sizes, buffers };
}

async function run() {
  const paths = require('../src/main/paths');
  const {
    SettingsStore,
    readJson,
    MAX_SETTINGS_BYTES,
    MAX_PRESET_ID_LENGTH,
    MAX_ACCELERATOR_LENGTH
  } = require('../src/main/settings');
  const {
    RecordingManager,
    toBoundedBuffer,
    normalizeRecordingMeta,
    replaceFileSafely,
    openOwnedRegularFile,
    commitStagedFileToUnique,
    moveFile,
    recordingWorkKey,
    MAX_INDEX_BYTES
  } = require('../src/main/recording');

  const cancelTimeoutStartedAt = Date.now();
  const cancelTimeoutResult = await ffmpeg.waitForClose(new Promise(() => {}), 25);
  check('FFmpeg cancellation wait has a finite default and reports timeout',
    ffmpeg.DEFAULT_CANCEL_TIMEOUT_MS === 5000
      && cancelTimeoutResult === false
      && Date.now() - cancelTimeoutStartedAt < 500);

  const timeoutStartedAt = Date.now();
  let ffmpegTimeoutCode = null;
  try {
    await ffmpeg.run([
      '-re', '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=10',
      '-t', '2', '-f', 'null', '-'
    ], { timeoutMs: 100 });
  } catch (error) {
    ffmpegTimeoutCode = error?.code;
  }
  check('FFmpeg has an app-level execution deadline',
    ffmpegTimeoutCode === 'TIMEOUT' && Date.now() - timeoutStartedAt < 5000,
    `code=${ffmpegTimeoutCode}`);

  // ---- settings + path handling -------------------------------------------------
  const settings = new SettingsStore();
  await settings.load();
  // Automatic faststart jobs would race tests that deliberately construct recovery
  // artifacts. Optimization itself is exercised explicitly at the end of this suite.
  await settings.update({ recordingsDir: RECORDINGS, optimizeMp4: false });
  await paths.ensureRecordingDirs(settings.recordingsDir);

  const existingCommitTarget = path.join(RECORDINGS, 'commit-race.mp4');
  const stagedCommitTarget = path.join(settings.tempDir, `rp4-${crypto.randomUUID()}.part.mp4`);
  await fsp.writeFile(existingCommitTarget, Buffer.from('keep-existing'));
  await fsp.writeFile(stagedCommitTarget, Buffer.from('new-recording'));
  const stagedCommitStats = await fsp.stat(stagedCommitTarget);
  const originalCopyFile = fsp.copyFile;
  let commitCopyCalls = 0;
  fsp.copyFile = (...args) => {
    commitCopyCalls += 1;
    return originalCopyFile(...args);
  };
  const committedRacePath = await commitStagedFileToUnique(
    stagedCommitTarget,
    RECORDINGS,
    'commit-race',
    'mp4'
  );
  fsp.copyFile = originalCopyFile;
  const committedRaceStats = await fsp.stat(committedRacePath);
  check('final recording commit never overwrites a newly occupied target name',
    (await fsp.readFile(existingCommitTarget, 'utf8')) === 'keep-existing'
      && (await fsp.readFile(committedRacePath, 'utf8')) === 'new-recording'
      && path.basename(committedRacePath) === 'commit-race (2).mp4');
  check('normal recording commit is an O(1) hard-link handoff',
    commitCopyCalls === 0
      && (stagedCommitStats.ino === 0 || committedRaceStats.ino === stagedCommitStats.ino),
    `copyCalls=${commitCopyCalls} inode=${stagedCommitStats.ino}->${committedRaceStats.ino}`);

  // Network and some removable filesystems cannot create a hard link. The fallback must
  // verify content rather than reusing the staging inode as the target identity.
  const fallbackSource = path.join(settings.tempDir, `rp4-${crypto.randomUUID()}.part.mp4`);
  await fsp.writeFile(fallbackSource, Buffer.from('copy-fallback-integrity-check'));
  const originalLink = fsp.link;
  fsp.link = async () => {
    const error = new Error('hard links unavailable');
    error.code = 'EPERM';
    throw error;
  };
  let fallbackTarget;
  try {
    fallbackTarget = await commitStagedFileToUnique(fallbackSource, RECORDINGS, 'copy-fallback', 'mp4');
  } finally {
    fsp.link = originalLink;
  }
  check('copy fallback verifies content before releasing staging',
    !fs.existsSync(fallbackSource)
      && (await fsp.readFile(fallbackTarget, 'utf8')) === 'copy-fallback-integrity-check');

  const remuxMp4Args = ffmpeg.remuxArguments('input.mp4', 'output.mp4');
  const remuxWebmArgs = ffmpeg.remuxArguments('input.webm', 'output.webm');
  const remuxMkvArgs = ffmpeg.remuxArguments('input.mkv', 'output.mkv');
  check('remux applies faststart only to MP4 output',
    remuxMp4Args.includes('-movflags')
      && !remuxWebmArgs.includes('-movflags')
      && !remuxMkvArgs.includes('-movflags'));

  check('settings persist to sandbox userData', fs.existsSync(paths.settingsFile()), paths.settingsFile());
  check('recordings dir is the configured one', settings.recordingsDir === RECORDINGS);
  check('temp + screenshot dirs created',
    fs.existsSync(settings.tempDir) && fs.existsSync(settings.screenshotsDir));
  check('legacy recordings require both the old settings and recordings paths',
    await paths.hasLegacyInstall(async (target) => target === paths.LEGACY_RECORDINGS_DIR) === false
      && await paths.hasLegacyInstall(async () => true) === true);

  const outsideRaw = path.join(SANDBOX, 'outside-lossless.raw');
  const linkedRaw = path.join(settings.tempDir, 'linked-lossless.raw');
  await fsp.writeFile(outsideRaw, Buffer.alloc(32, 7));
  let symlinkCheckSupported = true;
  try {
    await fsp.symlink(outsideRaw, linkedRaw, 'file');
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') symlinkCheckSupported = false;
    else throw error;
  }
  let linkedRawRejected = false;
  if (symlinkCheckSupported) {
    try {
      await openOwnedRegularFile(settings.tempDir, linkedRaw, 'r+');
    } catch {
      linkedRawRejected = true;
    }
  }
  check('lossless recovery refuses symbolic-link input files',
    !symlinkCheckSupported || linkedRawRejected);
  check('symbolic-link check leaves the external file untouched',
    (await fsp.stat(outsideRaw)).size === 32);

  // A settings file from an older version has no saved profile. Defaults must not be
  // substituted there, or the user's chosen preset would be overridden on first launch.
  const legacyShaped = require('../src/main/settings').normalize({
    selectedPreset: 'game',
    hotkeys: { recordToggle: 'Alt+F9' }
  });
  check('legacy settings keep their selected preset', legacyShaped.selectedPreset === 'game');
  check('legacy settings default to Korean', legacyShaped.language === 'ko');
  check('legacy settings have no substituted profile', legacyShaped.profile === null);
  check('legacy hotkeys survive normalization', legacyShaped.hotkeys.recordToggle === 'Alt+F9');
  check('missing hotkeys fall back to defaults',
    legacyShaped.hotkeys.clipSave === require('../src/main/settings').DEFAULT_HOTKEYS.clipSave);
  const boundedSettings = require('../src/main/settings').normalize({
    customPresets: [{ id: 'p'.repeat(MAX_PRESET_ID_LENGTH + 100), name: 'test', profile: {} }],
    hotkeys: { recordToggle: `Alt+${'K'.repeat(MAX_ACCELERATOR_LENGTH + 100)}` }
  });
  check('preset IDs and hotkeys have serialized-size bounds',
    boundedSettings.customPresets[0].id.length === MAX_PRESET_ID_LENGTH
      && boundedSettings.hotkeys.recordToggle.length === MAX_ACCELERATOR_LENGTH);
  const { HotkeyManager, getAcceleratorCandidates } = require('../src/main/hotkeys');
  const hotkeyManager = new HotkeyManager({ onTrigger: () => {} });
  const disabledHotkeys = Object.fromEntries(
    require('../src/main/settings').HOTKEY_ACTIONS.map((action) => [action, ''])
  );
  const disabledRegistrations = hotkeyManager.register(disabledHotkeys);
  check('hotkey manager registers disabled bindings safely and normalizes candidates',
    Object.values(disabledRegistrations).every((entry) => entry.reason === 'disabled')
      && getAcceleratorCandidates('CommandOrControl+Esc').includes('Control+Esc')
      && getAcceleratorCandidates('CommandOrControl+Esc').includes('CommandOrControl+Escape'));
  hotkeyManager.unregisterAll();

  await settings.update({ language: 'en' });
  check('English language preference persists', settings.value.language === 'en');
  await settings.update({ language: 'ko' });
  const { normalizeOptionsPatch } = require('../src/main/ipc');
  const boundedOptions = normalizeOptionsPatch({
    screenshotFormat: 'not-an-image',
    screenshotQuality: 87,
    clipBufferLimitMb: 9999
  });
  check('settings IPC normalizes screenshot and clip limits at the boundary',
    boundedOptions.screenshotFormat === 'png'
      && boundedOptions.screenshotQuality === 90
      && boundedOptions.clipBufferLimitMb === 512);
  check('settings IPC ignores non-finite numeric values',
    !Object.hasOwn(normalizeOptionsPatch({
      screenshotQuality: 'not-a-number', clipBufferLimitMb: Infinity
    }), 'screenshotQuality')
      && !Object.hasOwn(normalizeOptionsPatch({ clipBufferLimitMb: Infinity }), 'clipBufferLimitMb'));
  const losslessProfile = require('../src/main/settings').normalize({
    profile: { format: 'avi', resolution: 'lossless', fps: '60' }
  }).profile;
  check('lossless native-resolution profile survives normalization',
    losslessProfile.format === 'avi' && losslessProfile.resolution === 'lossless');

  await settings.update({ profile: { resolution: '1280x720', fps: '30' } });
  check('saved profile round-trips', settings.value.profile?.resolution === '1280x720',
    JSON.stringify(settings.value.profile));
  check('profile values are clamped',
    require('../src/main/settings').normalize({ profile: { fps: '9999', bitrate: '-4' } })
      .profile.fps === '240');
  await settings.update({
    selectedPreset: null,
    profile: { resolution: '2560x1440', fps: '120', bitrate: '24' }
  });
  check('profile and inactive preset persist atomically',
    settings.value.selectedPreset === null
      && settings.value.profile?.resolution === '2560x1440'
      && settings.value.profile?.fps === '120');

  await Promise.all(['atomic-a', 'atomic-b'].map((id) => settings.update((current) => ({
    customPresets: [{ id, name: id, profile: {} }, ...current.customPresets]
  }))));
  check('functional settings updates do not lose concurrent preset changes',
    ['atomic-a', 'atomic-b'].every((id) => settings.value.customPresets.some((item) => item.id === id)));

  const safeMeta = normalizeRecordingMeta({
    mode: 'screen',
    sourceName: 'x'.repeat(1000),
    width: 999999,
    requestedSystemAudio: true,
    unknownHugeField: 'y'.repeat(10000)
  });
  check('recording metadata uses an allowlist and bounds',
    safeMeta.sourceName.length === 160
      && safeMeta.width === 16384
      && safeMeta.requestedSystemAudio === true
      && !Object.hasOwn(safeMeta, 'unknownHugeField'));

  const replaceOriginal = path.join(SANDBOX, 'replace-original.bin');
  const replaceCandidate = path.join(SANDBOX, 'replace-candidate.bin');
  await fsp.writeFile(replaceOriginal, 'known-good');
  await fsp.writeFile(replaceCandidate, 'invalid-new');
  let replacementRejected = false;
  try {
    await replaceFileSafely(replaceOriginal, replaceCandidate, {
      validate: async () => { throw new Error('invalid media'); }
    });
  } catch {
    replacementRejected = true;
  }
  check('failed replacement validation restores the original',
    replacementRejected && await fsp.readFile(replaceOriginal, 'utf8') === 'known-good');

  const copyReplaceOriginal = path.join(SANDBOX, 'copy-replace-original.bin');
  const copyReplaceCandidate = path.join(SANDBOX, 'copy-replace-candidate.bin');
  await fsp.writeFile(copyReplaceOriginal, 'copy-known-good');
  await fsp.writeFile(copyReplaceCandidate, 'copy-invalid-new');
  const originalReplaceLink = fsp.link;
  fsp.link = async () => {
    const error = new Error('hard links unavailable');
    error.code = 'EPERM';
    throw error;
  };
  let copyReplacementRejected = false;
  try {
    await replaceFileSafely(copyReplaceOriginal, copyReplaceCandidate, {
      validate: async () => { throw new Error('invalid media'); }
    });
  } catch {
    copyReplacementRejected = true;
  } finally {
    fsp.link = originalReplaceLink;
  }
  check('copy-fallback replacement rollback restores the original',
    copyReplacementRejected
      && await fsp.readFile(copyReplaceOriginal, 'utf8') === 'copy-known-good');

  const raceOriginal = path.join(SANDBOX, 'replace-race-original.bin');
  const raceCandidate = path.join(SANDBOX, 'replace-race-candidate.bin');
  await fsp.writeFile(raceOriginal, 'known-good');
  await fsp.writeFile(raceCandidate, 'candidate');
  let raceBackupPath = null;
  try {
    await replaceFileSafely(raceOriginal, raceCandidate, {
      move: async (from, to) => {
        if (from === raceCandidate && to === raceOriginal) {
          await fsp.writeFile(raceOriginal, 'new-unrelated-file');
        }
        return moveFile(from, to);
      }
    });
  } catch (error) {
    raceBackupPath = error.backupPath;
  }
  check('replacement rollback never deletes a concurrently created file',
    (await fsp.readFile(raceOriginal, 'utf8')) === 'new-unrelated-file'
      && Boolean(raceBackupPath) && fs.existsSync(raceBackupPath));
  await Promise.allSettled([
    fsp.rm(raceOriginal, { force: true }),
    fsp.rm(raceCandidate, { force: true }),
    raceBackupPath ? fsp.rm(raceBackupPath, { force: true }) : Promise.resolve()
  ]);

  // A drive root must never be accepted as a recordings folder.
  check('drive root rejected as recordings dir', paths.isPlausibleRecordingsDir('D:\\') === false);
  check('relative path rejected as recordings dir', paths.isPlausibleRecordingsDir('recordings') === false);
  check('path containment allows nested file',
    paths.isInside(RECORDINGS, path.join(RECORDINGS, 'a', 'b.mp4')) === true);
  check('path containment blocks traversal',
    paths.isInside(RECORDINGS, path.join(RECORDINGS, '..', 'secret.mp4')) === false);
  check('bounded binary validation accepts typed arrays',
    toBoundedBuffer(new Uint8Array([1, 2]), 2).length === 2);
  let oversizedBinaryRejected = false;
  try {
    toBoundedBuffer(new Uint8Array([1, 2, 3]), 2);
  } catch {
    oversizedBinaryRejected = true;
  }
  check('bounded binary validation rejects before copying', oversizedBinaryRejected);

  const settingsSnapshot = await fsp.readFile(paths.settingsFile());
  await fsp.truncate(paths.settingsFile(), MAX_SETTINGS_BYTES + 1);
  const oversizedSettings = await readJson(paths.settingsFile());
  check('oversized settings file is backed up without parsing',
    oversizedSettings.value === null && Boolean(oversizedSettings.recovery?.backupPath));
  await fsp.writeFile(paths.settingsFile(), settingsSnapshot);
  let oversizedSettingsWriteRejected = false;
  try {
    await settings.writeSnapshot({ payload: 'x'.repeat(MAX_SETTINGS_BYTES + 1) });
  } catch {
    oversizedSettingsWriteRejected = true;
  }
  check('settings writer refuses to create an unreadably large settings file',
    oversizedSettingsWriteRejected);

  for (const conflict of ['foreign-temp', 'temp-file', 'screenshots-file']) {
    const root = path.join(SANDBOX, conflict);
    await fsp.mkdir(root, { recursive: true });
    if (conflict === 'foreign-temp') {
      await fsp.mkdir(path.join(root, paths.TEMP_DIR_NAME));
    } else if (conflict === 'temp-file') {
      await fsp.writeFile(path.join(root, paths.TEMP_DIR_NAME), 'not a directory');
    } else {
      await fsp.writeFile(path.join(root, paths.SCREENSHOTS_DIR_NAME), 'not a directory');
    }
    let rejected = false;
    try {
      await paths.ensureRecordingDirs(root);
    } catch {
      rejected = true;
    }
    check(`${conflict} recording folder conflict is rejected`, rejected);
    check(`${conflict} failure does not change saved recording path`,
      settings.recordingsDir === RECORDINGS);
  }

  const displayPayload = require('../src/main/displays').getDisplayPayload();
  const horizontalPair = displayPayload.displays
    .flatMap((left) => displayPayload.displays.map((right) => ({ left, right })))
    .find(({ left, right }) => (
      left.id !== right.id
      && left.bounds.x + left.bounds.width === right.bounds.x
      && Math.max(left.bounds.y, right.bounds.y)
        + 32 <= Math.min(left.bounds.y + left.bounds.height, right.bounds.y + right.bounds.height)
    ));
  if (horizontalPair) {
    const boundary = horizontalPair.right.bounds.x;
    const y = Math.max(horizontalPair.left.bounds.y, horizontalPair.right.bounds.y) + 16;
    check('cross-monitor area selection is rejected',
      require('../src/main/displays').normalizeDesktopArea({ x: boundary - 16, y, width: 32, height: 32 })
        === null);
  }

  const oversizedIndexPath = path.join(USER_DATA, 'recordings-index.json');
  await fsp.writeFile(oversizedIndexPath, 'x');
  await fsp.truncate(oversizedIndexPath, MAX_INDEX_BYTES + 1);
  const emittedRecordingEvents = [];
  const recordings = new RecordingManager({
    settings,
    emit: (channel, payload) => emittedRecordingEvents.push({ channel, payload })
  });
  const oversizedIndex = await recordings.loadIndex();
  check('oversized recording index is backed up without parsing',
    oversizedIndex.recovered && Boolean(oversizedIndex.backupPath));

  // Windows can expose the same temp directory through an 8.3 path or junction alias.
  // Ownership must be decided from the resolved path, not the lexical parent spelling.
  const tempAlias = path.join(SANDBOX, 'recording-temp-alias');
  await fsp.symlink(settings.tempDir, tempAlias, 'junction');
  const aliasArtifactSource = path.join(tempAlias, `rp4-${crypto.randomUUID()}.part.mp4`);
  await fsp.writeFile(aliasArtifactSource, Buffer.from('canonical temp alias'));
  const aliasArtifactCommit = await recordings.commitArtifactToUnique({
    sourcePath: aliasArtifactSource,
    recordingsDir: RECORDINGS,
    baseName: 'canonical-temp-alias',
    extension: 'mp4',
    meta: { mode: 'screen', sourceName: 'path alias' },
    durationMs: 500
  });
  const aliasArtifactRecovery = await recordings.sweepTempDir();
  check('artifact commit accepts a canonical alias of the owned temp directory',
    aliasArtifactRecovery.recovered.includes(aliasArtifactCommit.target)
      && !fs.existsSync(aliasArtifactCommit.journalPath)
      && recordings.metadata.has(aliasArtifactCommit.target));
  await fsp.rm(tempAlias, { recursive: true, force: true });

  // A successful user-visible commit and a failed temp cleanup are different phases.
  // In particular, a precise clip must never surface its longer source buffer as another
  // recovered recording merely because an antivirus/indexer held that temp file open.
  const artifactOriginal = path.join(settings.tempDir, `rp4-${crypto.randomUUID()}.part.mp4`);
  const artifactTrimmed = path.join(settings.tempDir, `rp4-${crypto.randomUUID()}.part.mp4`);
  await fsp.writeFile(artifactOriginal, Buffer.from('older private footage'));
  await fsp.writeFile(artifactTrimmed, Buffer.from('precise requested clip'));
  const originalArtifactRm = fsp.rm;
  fsp.rm = async (target, options) => {
    if (path.basename(String(target)) === path.basename(artifactOriginal)) {
      const error = new Error('simulated temporary file lock');
      error.code = 'EPERM';
      throw error;
    }
    return originalArtifactRm(target, options);
  };
  let committedArtifact;
  try {
    committedArtifact = await recordings.commitArtifactToUnique({
      sourcePath: artifactTrimmed,
      recordingsDir: RECORDINGS,
      baseName: 'clip-cleanup-journal',
      extension: 'mp4',
      cleanupPaths: [artifactOriginal],
      meta: { clip: true, mode: 'area', sourceName: 'journal test' },
      durationMs: 1000
    });
  } finally {
    fsp.rm = originalArtifactRm;
  }
  const artifactRecovery = await recordings.sweepTempDir();
  const artifactRecoveryFiles = (await fsp.readdir(RECORDINGS)).filter((name) => (
    name.startsWith('clip-cleanup-journal') && name.endsWith('.mp4')
  ));
  check('commit cleanup journal preserves one precise clip after an unlink failure',
    committedArtifact?.cleanupPending === true
      && (await fsp.readFile(committedArtifact.target, 'utf8')) === 'precise requested clip'
      && !fs.existsSync(artifactOriginal)
      && !fs.existsSync(artifactTrimmed)
      && artifactRecoveryFiles.length === 1
      && !artifactRecovery.recovered.some((filePath) => path.basename(filePath).includes('recovered')));

  // Simulate a process exit after the user-visible file is committed but before the
  // recording metadata index is written. The commit journal must restore ownership.
  const metadataCrashSource = path.join(settings.tempDir, `rp4-${crypto.randomUUID()}.part.mp4`);
  await fsp.writeFile(metadataCrashSource, Buffer.from('durable committed recording'));
  const metadataCrashCommit = await recordings.commitArtifactToUnique({
    sourcePath: metadataCrashSource,
    recordingsDir: RECORDINGS,
    baseName: 'post-commit-metadata-recovery',
    extension: 'mp4',
    meta: { mode: 'screen', sourceName: 'metadata recovery' },
    durationMs: 1250
  });
  check('artifact journal remains until recording metadata is durable',
    metadataCrashCommit.cleanupPending === false
      && fs.existsSync(metadataCrashCommit.journalPath)
      && !recordings.metadata.has(metadataCrashCommit.target));

  const metadataRecoveryManager = new RecordingManager({ settings, emit: () => {} });
  await metadataRecoveryManager.loadIndex();
  const metadataCrashRecovery = await metadataRecoveryManager.sweepTempDir();
  const metadataRecoveredItem = (await metadataRecoveryManager.list())
    .find((item) => item.filePath === metadataCrashCommit.target);
  const metadataRecoveredMeta = metadataRecoveryManager.metadata.get(metadataCrashCommit.target);
  check('startup recovery restores ownership after a post-commit crash',
    metadataCrashRecovery.recovered.includes(metadataCrashCommit.target)
      && !fs.existsSync(metadataCrashCommit.journalPath)
      && metadataRecoveredItem?.managed === true
      && Boolean(metadataRecoveredMeta?.fileIdentity));
  if (metadataRecoveredMeta) {
    recordings.metadata.set(metadataCrashCommit.target, metadataRecoveredMeta);
  }

  require('../src/main/ipc').registerIpcHandlers({
    settings,
    recordings,
    windowCrop: { query: async () => null },
    hotkeys: {
      dto: () => ({ hotkeys: {}, defaults: {}, registrations: {} }),
      register: () => ({}),
      unregisterAll: () => {}
    },
    isSmoke: true,
    setCaptureState: () => {}
  });
  const untrustedPage = path.join(SANDBOX, 'untrusted.html');
  await fsp.writeFile(untrustedPage, '<!doctype html><html><body>untrusted</body></html>');
  const untrustedWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: false,
      nodeIntegration: true,
      sandbox: false
    }
  });
  await untrustedWindow.loadFile(untrustedPage);
  const untrustedIpcResult = await untrustedWindow.webContents.executeJavaScript(`
    require('electron').ipcRenderer.invoke('app:info').then(
      () => 'unexpectedly-allowed',
      (error) => String(error && error.message || error)
    )
  `);
  check('registered IPC rejects an untrusted top-level webContents at runtime',
    /허용되지 않은 IPC 송신자/.test(untrustedIpcResult), untrustedIpcResult);

  const verificationEvents = [];
  const verificationManager = new RecordingManager({
    settings,
    emit: (channel, payload) => verificationEvents.push({ channel, payload })
  });
  const originalValidateMedia = ffmpeg.validateMedia;
  const originalCancelFfmpeg = ffmpeg.cancel;
  let activeVerifications = 0;
  let maxActiveVerifications = 0;
  const verificationCalls = [];
  ffmpeg.validateMedia = (filePath, options) => new Promise((resolve, reject) => {
    activeVerifications += 1;
    maxActiveVerifications = Math.max(maxActiveVerifications, activeVerifications);
    verificationCalls.push({
      filePath,
      options,
      resolve: (value) => { activeVerifications -= 1; resolve(value); },
      reject: (error) => { activeVerifications -= 1; reject(error); }
    });
  });
  const verifyA = path.join(RECORDINGS, 'verify-a.mp4');
  const verifyB = path.join(RECORDINGS, 'verify-b.mp4');
  verificationManager.metadata.set(verifyA, { status: 'verifying', durationMs: 4321 });
  verificationManager.metadata.set(verifyB, { status: 'verifying', durationMs: 8765 });
  const verifyPromiseA = verificationManager.enqueueVerification(verifyA, 4321);
  const verifyPromiseB = verificationManager.enqueueVerification(verifyB, 8765);
  await new Promise((resolve) => setImmediate(resolve));
  check('media validation queue limits decoding concurrency to one',
    verificationCalls.length === 1 && maxActiveVerifications === 1);
  check('media validation receives expected duration and a cancellable job id',
    verificationCalls[0]?.options?.expectedDurationMs === 4321
      && /^verify:/.test(verificationCalls[0]?.options?.jobId || ''));
  verificationCalls[0].resolve({});
  await verifyPromiseA;
  const queuedVerificationDeadline = Date.now() + 1000;
  while (verificationCalls.length < 2 && Date.now() < queuedVerificationDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  check('queued media validation starts after the previous decode',
    verificationCalls.length === 2 && maxActiveVerifications === 1);
  verificationCalls[1]?.resolve({});
  await verifyPromiseB;

  const cancelPath = path.join(RECORDINGS, 'verify-cancelled.mp4');
  verificationManager.metadata.set(cancelPath, { status: 'verifying', durationMs: 3000 });
  const cancelPromise = verificationManager.enqueueVerification(cancelPath, 3000);
  const cancellationVerificationDeadline = Date.now() + 1000;
  while (verificationCalls.length < 3 && Date.now() < cancellationVerificationDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const closeWithVerificationStartedAt = Date.now();
  await verificationManager.closeAllSessions();
  check('session handle shutdown does not wait for a full background decode',
    Date.now() - closeWithVerificationStartedAt < 100);
  ffmpeg.cancel = async (jobId) => {
    const call = verificationCalls.find((entry) => entry.options?.jobId === jobId);
    const error = new Error('cancelled for shutdown');
    error.code = 'CANCELLED';
    call?.reject(error);
    return Boolean(call);
  };
  await verificationManager.cancelAndDrainVerifications({ timeoutMs: 250 });
  await cancelPromise;
  check('shutdown cancellation preserves verification state for next startup',
    verificationManager.metadata.get(cancelPath)?.status === 'verifying'
      && verificationEvents.some((entry) => entry.payload?.state === 'cancelled')
      && !verificationEvents.some((entry) => (
        entry.payload?.filePath === cancelPath && entry.payload?.state === 'failed'
      )));
  ffmpeg.validateMedia = originalValidateMedia;
  ffmpeg.cancel = originalCancelFfmpeg;

  const timeoutVerificationEvents = [];
  const timeoutVerificationManager = new RecordingManager({
    settings,
    emit: (channel, payload) => timeoutVerificationEvents.push({ channel, payload })
  });
  const timeoutVerificationPath = path.join(RECORDINGS, 'verify-timeout.mp4');
  timeoutVerificationManager.metadata.set(timeoutVerificationPath, {
    status: 'verifying', durationMs: 3000, format: 'mp4'
  });
  ffmpeg.validateMedia = async () => {
    const error = new Error('simulated timeout');
    error.code = 'TIMEOUT';
    throw error;
  };
  await timeoutVerificationManager.enqueueVerification(timeoutVerificationPath, 3000);
  check('verification timeout keeps media unverified instead of marking it invalid',
    timeoutVerificationManager.metadata.get(timeoutVerificationPath)?.status === 'unverified'
      && timeoutVerificationEvents.some((entry) => entry.payload?.state === 'timed-out'));
  ffmpeg.validateMedia = originalValidateMedia;

  const optimizeWakeupManager = new RecordingManager({ settings, emit: () => {} });
  let optimizeDrains = 0;
  optimizeWakeupManager.drainOptimizeQueue = async () => {
    optimizeDrains += 1;
    optimizeWakeupManager.optimizeQueue.shift();
    if (optimizeDrains === 1) {
      queueMicrotask(() => optimizeWakeupManager.optimizeQueue.push({
        filePath: path.join(RECORDINGS, 'late-optimize.mp4'), durationMs: 1
      }));
    }
  };
  optimizeWakeupManager.enqueueOptimize(path.join(RECORDINGS, 'first-optimize.mp4'), 1);
  const optimizeWakeupDeadline = Date.now() + 1000;
  while (optimizeDrains < 2 && Date.now() < optimizeWakeupDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  check('optimization drain restarts when work arrives during completion',
    optimizeDrains === 2 && optimizeWakeupManager.optimizeQueue.length === 0);

  const rendererCoreSource = await fsp.readFile(
    path.join(__dirname, '..', 'src', 'renderer', 'core.js'), 'utf8'
  );
  const rendererAppSource = await fsp.readFile(
    path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'
  );
  const terminalWrites = [];
  const terminalWindow = {
    rp4: {
      writeRecordingChunk: async (payload) => {
        terminalWrites.push(new Uint8Array(payload.buffer).byteLength);
        return { warning: 'disk pressure' };
      },
      reportFinalizeProgress: () => {}
    },
    setTimeout,
    clearTimeout
  };
  terminalWindow.window = terminalWindow;
  const terminalContext = vm.createContext({
    window: terminalWindow,
    document: { querySelector: () => null, querySelectorAll: () => [] },
    Element: class Element {}
  });
  vm.runInContext(rendererCoreSource, terminalContext);
  const terminalResult = await terminalWindow.RP4.util.writeBlobInSlices(
    'terminal-test',
    new Blob([Buffer.alloc(16 * 1024 * 1024 + 1)]),
    { terminal: true }
  );
  check('terminal Blob flushes every IPC slice after a disk warning',
    terminalWrites.length === 3
      && terminalWrites.reduce((total, size) => total + size, 0) === 16 * 1024 * 1024 + 1
      && terminalResult?.warning === 'disk pressure');
  check('failed shutdown restores the renderer capture lifecycle',
    /abortCaptureShutdown[\s\S]*captureLifecycle = 'idle'/.test(rendererCoreSource)
      && /RP4\.lifecycle\.abortShutdown\(\)/.test(rendererAppSource));

  // A stale crop host must never satisfy or clear a request belonging to its successor.
  const { WindowCropService } = require('../src/main/window-crop');
  const cropService = new WindowCropService();
  const staleChild = {};
  const currentChild = {};
  cropService.unsupported = false;
  cropService.child = currentChild;
  cropService.generation = 2;
  let cropResolved = false;
  const cropResult = new Promise((resolve) => {
    cropService.pending.set('q-test', {
      child: currentChild,
      generation: 2,
      timer: setTimeout(() => resolve(null), 1000),
      resolve: (value) => {
        cropResolved = true;
        resolve(value);
      }
    });
  });
  cropService.handleLine(staleChild, 1, 'RP4:q-test:null');
  check('stale crop host response is ignored', !cropResolved && cropService.pending.has('q-test'));
  cropService.handleLine(currentChild, 2, 'RP4:q-test:{"x":1,"y":2,"width":3,"height":4}');
  check('current crop host owns its response', (await cropResult)?.width === 3);
  cropService.child = null;

  const pipeFailureService = new WindowCropService();
  const pipeChild = new EventEmitter();
  pipeChild.killed = false;
  pipeChild.kill = () => { pipeChild.killed = true; };
  pipeChild.stdin = new EventEmitter();
  pipeChild.stdin.writable = true;
  pipeChild.stdin.write = (_value, callback) => setImmediate(() => callback(new Error('EPIPE')));
  pipeFailureService.unsupported = false;
  pipeFailureService.child = pipeChild;
  pipeFailureService.generation = 7;
  pipeFailureService.ensureHost = async () => pipeChild;
  const pipeFailureResult = await pipeFailureService.query('1234');
  check('window crop pipe failure resolves safely', pipeFailureResult === null && pipeChild.killed);

  // Main waits for an explicit renderer ACK even before a recording session exists.
  const windowHelpers = require('../src/main/windows');
  const fakeSessionWindow = new EventEmitter();
  let querySessionEndCalls = 0;
  let sessionEndCalls = 0;
  windowHelpers.attachSessionEndHandlers(fakeSessionWindow, {
    onQuerySessionEnd: () => {
      querySessionEndCalls += 1;
      return true;
    },
    onSessionEnd: () => { sessionEndCalls += 1; }
  });
  let querySessionEndPrevented = false;
  fakeSessionWindow.emit('query-session-end', {
    preventDefault: () => { querySessionEndPrevented = true; }
  });
  fakeSessionWindow.emit('session-end', {});
  check('Windows session end lifecycle delays volatile capture only at query-session-end',
    querySessionEndCalls === 1 && querySessionEndPrevented && sessionEndCalls === 1);
  const electron = require('electron');
  const originalShowMessageBox = electron.dialog.showMessageBox;
  const unresponsivePrompts = [];
  electron.dialog.showMessageBox = async (_window, options) => {
    unresponsivePrompts.push(options);
    return { response: unresponsivePrompts.length === 1 ? 0 : 1 };
  };
  const unresponsiveWait = await windowHelpers.confirmRendererUnresponsive(
    { isDestroyed: () => false },
    { language: 'en', recordingActive: true }
  );
  const unresponsiveExit = await windowHelpers.confirmRendererUnresponsive(
    { isDestroyed: () => false },
    { language: 'ko', recordingActive: false }
  );
  electron.dialog.showMessageBox = originalShowMessageBox;
  check('renderer unresponsive policy waits for user choice and grants recordings more time',
    unresponsiveWait === 'wait'
      && unresponsiveExit === 'exit'
      && unresponsivePrompts[0]?.buttons?.[0] === 'Keep Waiting'
      && windowHelpers.UNRESPONSIVE_RECORDING_GRACE_MS > windowHelpers.UNRESPONSIVE_GRACE_MS);

  const fakeContents = new EventEmitter();
  let requestedClipShutdownMode = null;
  fakeContents.send = (channel, payload) => {
    if (channel === 'app:finalize-recordings') {
      requestedClipShutdownMode = payload.clipShutdownMode;
      const emitAck = (eventName, progress = undefined) => require('electron').ipcMain.emit(
        eventName, { sender: fakeContents }, { requestId: payload.requestId, progress }
      );
      setImmediate(() => emitAck('app:shutdown-accepted'));
      setTimeout(() => emitAck('app:shutdown-progress', { phase: 'write', completedBytes: 1 }), 30);
      setTimeout(() => emitAck('app:shutdown-progress', { phase: 'write', completedBytes: 2 }), 65);
      setTimeout(() => emitAck('app:shutdown-ready'), 100);
    }
  };
  const fakeWindow = { isDestroyed: () => false, webContents: fakeContents };
  let shutdownOptions = null;
  const fakeRecordings = {
    hasActiveSessions: () => false,
    hasPendingRecordings: () => false,
    finalizeAllSessions: async (options) => {
      shutdownOptions = options;
      return [];
    }
  };
  const shutdownStartedAt = Date.now();
  const drained = await windowHelpers.drainRecordings(
    fakeWindow,
    fakeRecordings,
    { timeoutMs: 50, clipShutdownMode: 'wait-current-save' }
  );
  check('shutdown heartbeat extends the inactivity deadline',
    drained.rendererAccepted === true
      && drained.rendererReady === true
      && drained.timedOut === false
      && requestedClipShutdownMode === 'wait-current-save'
      && shutdownOptions.failureReason === null
      && Date.now() - shutdownStartedAt >= 90);

  const syntheticHeartbeatContents = new EventEmitter();
  let syntheticHeartbeat = null;
  syntheticHeartbeatContents.send = (channel, payload) => {
    if (channel !== 'app:finalize-recordings') return;
    require('electron').ipcMain.emit(
      'app:shutdown-accepted', { sender: syntheticHeartbeatContents }, { requestId: payload.requestId }
    );
    let sequence = 0;
    syntheticHeartbeat = setInterval(() => {
      sequence += 1;
      require('electron').ipcMain.emit(
        'app:shutdown-progress',
        { sender: syntheticHeartbeatContents },
        { requestId: payload.requestId, progress: { phase: 'shutdown-finalizing', sequence } }
      );
    }, 10);
  };
  const syntheticHeartbeatStartedAt = Date.now();
  const syntheticHeartbeatResult = await windowHelpers.drainRecordings(
    { isDestroyed: () => false, webContents: syntheticHeartbeatContents },
    fakeRecordings,
    { timeoutMs: 50, maxTotalMs: 250 }
  );
  clearInterval(syntheticHeartbeat);
  check('synthetic shutdown heartbeat cannot mask stalled finalization',
    syntheticHeartbeatResult.rendererAccepted === true
      && syntheticHeartbeatResult.rendererReady === false
      && syntheticHeartbeatResult.timedOut === true
      && Date.now() - syntheticHeartbeatStartedAt < 180);

  const hardLimitContents = new EventEmitter();
  let hardLimitHeartbeat = null;
  hardLimitContents.send = (channel, payload) => {
    if (channel !== 'app:finalize-recordings') return;
    require('electron').ipcMain.emit(
      'app:shutdown-accepted', { sender: hardLimitContents }, { requestId: payload.requestId }
    );
    let completedBytes = 0;
    hardLimitHeartbeat = setInterval(() => {
      completedBytes += 1;
      require('electron').ipcMain.emit(
        'app:shutdown-progress',
        { sender: hardLimitContents },
        { requestId: payload.requestId, progress: { phase: 'stuck', completedBytes } }
      );
    }, 15);
  };
  const hardLimitStartedAt = Date.now();
  const hardLimited = await windowHelpers.drainRecordings(
    { isDestroyed: () => false, webContents: hardLimitContents },
    fakeRecordings,
    { timeoutMs: 40, maxTotalMs: 80 }
  );
  clearInterval(hardLimitHeartbeat);
  check('shutdown hard deadline cannot be extended by heartbeat',
    hardLimited.timedOut === true && Date.now() - hardLimitStartedAt < 180);

  const failedContents = new EventEmitter();
  failedContents.send = (channel, payload) => {
    if (channel !== 'app:finalize-recordings') return;
    setImmediate(() => require('electron').ipcMain.emit(
      'app:shutdown-failed',
      { sender: failedContents },
      { requestId: payload.requestId, error: 'simulated clip save failure' }
    ));
  };
  let failedFinalizeCalls = 0;
  const failedDrain = await windowHelpers.drainRecordings(
    { isDestroyed: () => false, webContents: failedContents },
    {
      hasActiveSessions: () => false,
      hasPendingRecordings: () => false,
      finalizeAllSessions: async () => { failedFinalizeCalls += 1; return []; }
    },
    { timeoutMs: 100 }
  );
  check('clip save failure aborts shutdown before forced finalization',
    failedDrain.shutdownFailed === true
      && /simulated/.test(failedDrain.error)
      && failedFinalizeCalls === 0);

  const rejectedReadyContents = new EventEmitter();
  rejectedReadyContents.send = (channel, payload) => {
    if (channel !== 'app:finalize-recordings') return;
    setImmediate(() => require('electron').ipcMain.emit(
      'app:shutdown-ready',
      { sender: rejectedReadyContents },
      { requestId: payload.requestId, ok: false, error: 'simulated recording save failure' }
    ));
  };
  const rejectedReadyDrain = await windowHelpers.drainRecordings(
    { isDestroyed: () => false, webContents: rejectedReadyContents },
    fakeRecordings,
    { timeoutMs: 100 }
  );
  check('shutdown-ready with ok:false is treated as a failed save, not success',
    rejectedReadyDrain.shutdownFailed === true
      && /simulated recording save failure/.test(rejectedReadyDrain.error));

  let closeAttempts = 0;
  const closeFailureSession = {
    handleClosed: false,
    failed: null,
    handle: { close: async () => { closeAttempts += 1; throw new Error('simulated EIO'); } }
  };
  await recordings.closeSessionHandle(closeFailureSession);
  await recordings.closeSessionHandle(closeFailureSession);
  check('unexpected recording close error becomes a single partial-save failure',
    closeAttempts === 1 && /simulated EIO/.test(closeFailureSession.failed));

  // ---- capture real MediaRecorder output ----------------------------------------
  const win = new BrowserWindow({
    show: false,
    webPreferences: { contextIsolation: true, backgroundThrottling: false }
  });
  const page = path.join(SANDBOX, 'page.html');
  fs.writeFileSync(page, '<!doctype html><html><body>itest</body></html>', 'utf8');
  await win.loadFile(page);
  untrustedWindow.destroy();

  const i18nSource = await fsp.readFile(path.join(__dirname, '..', 'src', 'renderer', 'i18n.js'), 'utf8');
  const i18nResult = JSON.parse(await win.webContents.executeJavaScript(`
    (async () => {
      document.body.innerHTML = [
        '<button id="translated" aria-label="닫기">스크린샷</button>',
        '<span id="untranslated" title="번역 목록에 없는 속성">번역 목록에 없는 문장</span>'
      ].join('');
      window.RP4 = {};
      eval(${JSON.stringify(i18nSource)});
      window.RP4.i18n.setLanguage('en');
      // Unknown Korean used to be assigned back to itself by MutationObserver
      // forever, preventing this timer (and the whole app) from ever progressing.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const button = document.getElementById('translated');
      const untranslated = document.getElementById('untranslated');
      const english = { text: button.textContent, label: button.getAttribute('aria-label') };
      const unknown = { text: untranslated.textContent, title: untranslated.title };
      const notice = window.RP4.i18n.formatMessage('recordingsRecoveryFailed', {
        count: 2,
        tempDir: 'D:\\\\safe-temp'
      });
      const dynamic = {
        screenshot: window.RP4.i18n.formatMessage('screenshotSaved', {
          fileName: 'capture.png', width: 1920, height: 1080
        }),
        deletion: window.RP4.i18n.formatMessage('recordingDeleteConfirm', {
          fileName: 'capture.mp4'
        })
      };
      window.RP4.i18n.setLanguage('ko');
      const korean = { text: button.textContent, label: button.getAttribute('aria-label') };
      return JSON.stringify({ english, unknown, korean, notice, dynamic });
    })()
  `));
  check('UI language switches to English and back to Korean',
    i18nResult.english.text === 'Screenshot'
      && i18nResult.english.label === 'Close'
      && i18nResult.unknown.text === '번역 목록에 없는 문장'
      && i18nResult.unknown.title === '번역 목록에 없는 속성'
      && i18nResult.notice === 'Could not recover 2 previous recording(s). Originals were preserved in D:\\safe-temp.'
      && i18nResult.dynamic.screenshot === 'Screenshot saved: capture.png (1920x1080)'
      && i18nResult.dynamic.deletion === 'capture.mp4\n\nMove this file to the Recycle Bin?'
      && i18nResult.korean.text === '스크린샷'
      && i18nResult.korean.label === '닫기');

  const modalSource = await fsp.readFile(path.join(__dirname, '..', 'src', 'renderer', 'modal.js'), 'utf8');
  const modalKeyboardResult = JSON.parse(await win.webContents.executeJavaScript(`
    (async () => {
      document.body.innerHTML = '<button id="before">before</button>';
      const before = document.getElementById('before');
      before.focus();
      window.RP4 = { i18n: { translate: (value) => value } };
      eval(${JSON.stringify(modalSource)});
      const first = window.RP4.dialog.confirmAction({ title: 'Delete', message: 'x' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const cancel = document.querySelector('.dialog-button');
      cancel.focus();
      cancel.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', bubbles: true, cancelable: true
      }));
      const stillOpenAfterCancelEnter = window.RP4.dialog.isDialogOpen();
      cancel.click();
      const cancelResult = await first;
      const second = window.RP4.dialog.confirmAction({ title: 'Delete', message: 'x' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      const confirm = document.querySelector('.dialog-button.primary');
      confirm.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', bubbles: true, cancelable: true, isComposing: true
      }));
      const stillOpenWhileComposing = window.RP4.dialog.isDialogOpen();
      document.querySelector('.dialog-button').click();
      const composingResult = await second;
      return JSON.stringify({
        stillOpenAfterCancelEnter,
        cancelResult,
        stillOpenWhileComposing,
        composingResult,
        focusRestored: document.activeElement === before
      });
    })()
  `));
  check('confirmation modal honors cancel focus, IME composition, and focus restoration',
    modalKeyboardResult.stillOpenAfterCancelEnter === true
      && modalKeyboardResult.cancelResult === false
      && modalKeyboardResult.stillOpenWhileComposing === true
      && modalKeyboardResult.composingResult === false
      && modalKeyboardResult.focusRestored === true);

  const bgraCopy = JSON.parse(await win.webContents.executeJavaScript(`
    (async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 64; canvas.height = 48;
      const context = canvas.getContext('2d', { alpha: false });
      context.fillStyle = '#ff3b13';
      context.fillRect(0, 0, canvas.width, canvas.height);
      const stream = canvas.captureStream(10);
      const track = stream.getVideoTracks()[0];
      const processor = new MediaStreamTrackProcessor({ track });
      const reader = processor.readable.getReader();
      const pendingFrame = reader.read();
      context.fillStyle = '#ff5a1f';
      context.fillRect(0, 0, canvas.width, canvas.height);
      const { value: frame } = await pendingFrame;
      const bytes = new Uint8Array(64 * 48 * 4);
      await frame.copyTo(bytes, {
        format: 'BGRA',
        layout: [{ offset: 0, stride: 64 * 4 }]
      });
      frame.close();
      await reader.cancel();
      track.stop();
      return JSON.stringify({ bytes: bytes.byteLength, alpha: bytes[3] });
    })()
  `));
  check('renderer can copy native BGRA frames for uncompressed recording',
    bgraCopy.bytes === 64 * 48 * 4 && bgraCopy.alpha === 255,
    `${bgraCopy.bytes} bytes`);

  const preloadSource = await fsp.readFile(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
  const ipcSource = await fsp.readFile(path.join(__dirname, '..', 'src', 'main', 'ipc.js'), 'utf8');
  const captureSource = await fsp.readFile(
    path.join(__dirname, '..', 'src', 'renderer', 'capture.js'), 'utf8'
  );
  const rendererAppSourceForScreenshot = await fsp.readFile(
    path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'
  );
  const recorderSource = await fsp.readFile(
    path.join(__dirname, '..', 'src', 'renderer', 'recorder.js'),
    'utf8'
  );
  const pausedTimeline = JSON.parse(await win.webContents.executeJavaScript(`
    (() => {
      window.RP4 = { state: {}, els: {}, util: {} };
      eval(${JSON.stringify(recorderSource)});
      const context = {
        losslessSourceFirstTimestampUs: null,
        losslessLastTimestampUs: null,
        losslessFirstTimestampUs: null,
        losslessPausedAccumUs: 0
      };
      const first = window.RP4.recorder.normalizeLosslessTimestamp(context, 1000000);
      const beforePause = window.RP4.recorder.normalizeLosslessTimestamp(context, 2000000);
      context.losslessPausedAccumUs = 10000000;
      const resumed = window.RP4.recorder.normalizeLosslessTimestamp(context, 12000000);
      return JSON.stringify({ first, beforePause, resumed, last: context.losslessLastTimestampUs });
    })()
  `));
  check('lossless frame timestamps exclude a paused source-time interval',
    pausedTimeline.first === 0 && pausedTimeline.beforePause === 1000000
      && pausedTimeline.resumed === 1000000 && pausedTimeline.last === 1000000);
  check('lossless frames use a transferable MessagePort instead of invoke per frame',
    preloadSource.includes("ipcRenderer.postMessage('lossless:open-writer'")
      && recorderSource.includes("type: 'rp4:lossless-writer-port'")
      && recorderSource.includes("writer.port.postMessage(['write'")
      && !preloadSource.includes("invokeWithBoundedBuffer('lossless:write-frame'"));
  check('legacy lossless buffer IPC handlers are no longer registered',
    !ipcSource.includes("handleMain('lossless:write-frame'")
      && !ipcSource.includes("handleMain('lossless:write-audio'"));
  check('screenshot encoding uses one quality policy and exposes the WebP limit',
    ipcSource.includes('normalizeScreenshotQuality(payload.quality)')
      && rendererAppSourceForScreenshot.includes('WebP는 원본 해상도를 유지하며 선택한 품질로 압축합니다.'));
  check('renderer lossless frame queue is explicitly bounded',
    /LOSSLESS_FRAME_QUEUE_SIZE\s*=\s*3/.test(recorderSource)
      && recorderSource.includes('losslessDroppedFrames'));
  check('lossless packets and writer drain have bounded ACK waits',
    recorderSource.includes('LOSSLESS_ACK_TIMEOUT_MS = 15000')
      && recorderSource.includes('LOSSLESS_DRAIN_TIMEOUT_MS = 15000')
      && recorderSource.includes('window.clearTimeout(pending.timer)')
      && recorderSource.includes("addEventListener('messageerror'")
      && ipcSource.includes("port.on('close'"));
  check('lossless PCM queue is byte-bounded before allocation',
    recorderSource.includes('MAX_LOSSLESS_AUDIO_QUEUE_BYTES = 8 * 1024 * 1024')
      && recorderSource.includes('losslessAudioQueuedBytes + bytes'));
  check('lossless performance excludes paused time and capture failures close audio context',
    recorderSource.includes('Math.max(1, elapsedMs(context))')
      && captureSource.includes('await audioContext?.close().catch(() => {})'));
  const rendererAppSourceForPicker = await fsp.readFile(
    path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'
  );
  const indexSource = await fsp.readFile(path.join(__dirname, '..', 'src', 'index.html'), 'utf8');
  check('closing the source picker invalidates an in-flight restore',
    /function closeSourceModal[\s\S]*sourceSelectionGeneration \+= 1/.test(rendererAppSourceForPicker)
      && /prepareWindowSource[\s\S]*generation !== state\.sourceSelectionGeneration/.test(rendererAppSourceForPicker)
      && /closeSourceModal\(\{ invalidate: false \}\)[\s\S]*chooseSource/.test(rendererAppSourceForPicker));
  check('renderer checks the WebP cap before allocating its canvas',
    /bitmap\.width \* bitmap\.height > MAX_RENDERER_SCREENSHOT_PIXELS[\s\S]*createElement\('canvas'\)/
      .test(captureSource));
  check('source and audio controls expose dialog and accessible names',
    /id="sourceModal"[^>]*role="dialog"[^>]*aria-modal="true"/.test(indexSource)
      && /id="micToggle"[^>]*aria-label="마이크 녹음"/.test(indexSource)
      && /id="systemVolume"[^>]*aria-label="시스템 오디오 음량"/.test(indexSource));

  const clipsSource = await fsp.readFile(path.join(__dirname, '..', 'src', 'renderer', 'clips.js'), 'utf8');
  const clipPolicyResult = JSON.parse(await win.webContents.executeJavaScript(`
    (async () => {
      window.RP4 = {
        state: {
          appSettings: { clipBufferLimitMb: 256 },
          captureLifecycle: 'clip',
          clip: { sentinel: true },
          clipSavePromise: null,
          clipSaving: false,
          lastClipSaveResult: { ok: true, marker: 'completed-before-confirmation' }
        },
        els: {},
        util: {}
      };
      eval(${JSON.stringify(clipsSource)});
      const completed = await window.RP4.clips.prepareForShutdown('wait-current-save');
      window.RP4.state.lastClipSaveResult = null;
      window.RP4.state.clipSavePromise = Promise.resolve({ ok: true, marker: 'still-running' });
      const running = await window.RP4.clips.prepareForShutdown('wait-current-save');
      const activeLimit = window.RP4.clips.policy.activeBufferLimit({
        pendingSnapshotBytes: 190 * 1024 * 1024
      });
      const highBitrateSegmentMs = window.RP4.clips.policy.segmentDurationMs({
        bitrateMbps: 1000,
        audioBitrateKbps: 320,
        clipDurationSeconds: 300
      });
      const boundaryTiming = window.RP4.clips.policy.clipTiming({
        requestedAt: 11500,
        endedAt: 12000,
        epochs: [
          { startedAt: 10000, endedAt: 11000, pausedAccumMs: 0 },
          { startedAt: 11000, endedAt: 12000, pausedAccumMs: 0 }
        ]
      }, 2000);
      const restoredSession = {
        profile: { clipDurationSeconds: 300 },
        segmentMs: 1000,
        pendingSnapshotBytes: 190 * 1024 * 1024,
        completedEpochs: [],
        currentEpoch: { startedAt: Date.now() - 1000, chunks: [] },
        stopping: false
      };
      const failedSnapshot = {
        epochs: [{
          startedAt: Date.now() - 2000,
          endedAt: Date.now() - 1000,
          initChunk: { size: 190 * 1024 * 1024 },
          chunks: []
        }]
      };
      window.RP4.state.clip = restoredSession;
      window.RP4.clips.policy.restoreFailedSnapshot(
        restoredSession,
        failedSnapshot,
        190 * 1024 * 1024
      );
      return JSON.stringify({
        completedMarker: completed.marker,
        runningMarker: running.marker,
        activeLimit,
        highBitrateSegmentMs,
        boundaryDurationMs: boundaryTiming.durationMs,
        boundaryEndOffsetMs: boundaryTiming.endOffsetMs,
        restoredEpochs: restoredSession.completedEpochs.length,
        restoredPendingBytes: restoredSession.pendingSnapshotBytes,
        restoredActiveBytes: restoredSession.completedEpochs[0]?.initChunk?.size || 0,
        clipSaving: window.RP4.state.clipSaving
      });
    })()
  `));
  check('shutdown wait mode never starts a second clip save',
    clipPolicyResult.completedMarker === 'completed-before-confirmation'
      && clipPolicyResult.runningMarker === 'still-running'
      && clipPolicyResult.clipSaving === false);
  check('pending snapshot reduces the active clip memory allowance',
    clipPolicyResult.activeLimit === 66 * 1024 * 1024,
    `${clipPolicyResult.activeLimit} bytes`);
  check('high bitrate shortens rolling clip epochs',
    clipPolicyResult.highBitrateSegmentMs === 1000,
    `${clipPolicyResult.highBitrateSegmentMs} ms`);
  check('clip timing excludes frames captured after the save request',
    clipPolicyResult.boundaryDurationMs === 1500
      && clipPolicyResult.boundaryEndOffsetMs === 500,
    `${clipPolicyResult.boundaryDurationMs} ms + ${clipPolicyResult.boundaryEndOffsetMs} ms offset`);
  check('failed clip save restores its snapshot before memory pruning',
    clipPolicyResult.restoredEpochs === 1
      && clipPolicyResult.restoredPendingBytes === 0
      && clipPolicyResult.restoredActiveBytes === 190 * 1024 * 1024);

  const recorded = await recordChunks(win, { seconds: 5, timeslice: 1000 });
  check('renderer produced MP4 chunks', recorded.buffers.length >= 2,
    `${recorded.buffers.length} chunks, mime=${recorded.mime}`);
  check('first chunk is a small init segment', recorded.sizes[0] < recorded.sizes[1],
    `init=${recorded.sizes[0]}B media=${recorded.sizes[1]}B`);

  // ---- normal recording: stop must be effectively instant -----------------------
  const meta = {
    mode: 'screen',
    modeLabel: '전체 화면',
    sourceName: '테스트 소스',
    format: 'mp4',
    mimeType: recorded.mime,
    width: 1280,
    height: 720,
    fps: 30,
    bitrateMbps: 4,
    audioBitrateKbps: 192,
    encoderPreset: 'veryfast'
  };

  const session = await recordings.start(meta, { webContentsId: win.webContents.id });
  check('recording writes straight to the target container', session.directToTarget === true,
    `container=${session.recordedContainer} codec=${session.recordedCodec}`);
  check('renderer receives the authoritative main-process write queue limit',
    session.maxQueuedBytes === recordings.maxSessionQueuedBytes
      && recorderSource.includes('session.maxQueuedBytes'));

  let written = 0;
  for (const buffer of recorded.buffers) {
    const result = await recordings.write(
      { sessionId: session.sessionId, buffer },
      { webContentsId: win.webContents.id }
    );
    written = result.bytes;
  }
  check('all bytes streamed to disk',
    written === recorded.buffers.reduce((sum, b) => sum + b.length, 0), `${written} bytes`);

  // Another renderer must not be able to write into someone else's session.
  let ownershipEnforced = false;
  try {
    await recordings.write(
      { sessionId: session.sessionId, buffer: Buffer.from([1, 2, 3]) },
      { webContentsId: win.webContents.id + 999 }
    );
  } catch {
    ownershipEnforced = true;
  }
  check('session rejects writes from another renderer', ownershipEnforced);
  let duplicateSessionRejected = false;
  try {
    await recordings.start(meta, { webContentsId: win.webContents.id });
  } catch {
    duplicateSessionRejected = true;
  }
  check('renderer cannot exhaust handles with duplicate sessions', duplicateSessionRejected);

  const stopStarted = Date.now();
  const saved = await recordings.stop({ sessionId: session.sessionId, durationMs: 5000 });
  const stopMs = Date.now() - stopStarted;

  check('stop returned a saved recording', Boolean(saved), saved?.name);
  check('saved file is .mp4', saved?.name?.toLowerCase().endsWith('.mp4') === true, saved?.name);
  check('no conversion was performed', saved?.converted === false);
  const lingeringCommitJournals = (await fsp.readdir(settings.tempDir))
    .filter((name) => /^rp4-[0-9a-f-]{36}\.commit\.json$/i.test(name));
  check('durable metadata removes the completed commit journal',
    lingeringCommitJournals.length === 0,
    lingeringCommitJournals.join(', '));
  // The whole point of the change: stopping is a close plus a rename.
  check('stop completes in under 250 ms', stopMs < 250, `${stopMs} ms`);

  // A same-name external replacement must lose RP4 ownership before it reaches any
  // destructive action. Use rename to model sync clients that atomically swap a download
  // into place rather than merely writing the old file in place.
  const ownershipPath = path.join(RECORDINGS, 'ownership-replaced.mp4');
  const ownershipReplacement = path.join(RECORDINGS, 'ownership-external-source.mp4');
  await fsp.copyFile(saved.filePath, ownershipPath);
  const ownershipStats = await fsp.stat(ownershipPath);
  await recordings.setMetadata(ownershipPath, {
    status: 'complete', bytes: ownershipStats.size, durationMs: 1
  });
  await fsp.writeFile(ownershipReplacement, Buffer.alloc(2048, 0x7f));
  await fsp.rm(ownershipPath, { force: true });
  await fsp.rename(ownershipReplacement, ownershipPath);
  const ownershipListed = (await recordings.list()).find((entry) => entry.filePath === ownershipPath);
  let ownershipTrashCalled = false;
  const ownershipDeleted = await recordings.trashRecording(ownershipPath, {
    trash: async () => { ownershipTrashCalled = true; await fsp.rm(ownershipPath, { force: true }); }
  });
  check('same-name external replacement is listed as unmanaged',
    ownershipListed?.managed === false && ownershipListed?.status === 'unmanaged');
  check('same-name external replacement cannot be sent to trash',
    ownershipDeleted === false && ownershipTrashCalled === false && fs.existsSync(ownershipPath));
  await fsp.rm(ownershipPath, { force: true });

  // A pre-0.2.24 index has descriptive data but no immutable ownership proof.  Even a
  // same-size external replacement must stay read-only until it is explicitly adopted.
  const legacyOwnershipPath = path.join(RECORDINGS, 'legacy-ownership-unverified.mp4');
  await fsp.copyFile(saved.filePath, legacyOwnershipPath);
  const legacyOwnershipStats = await fsp.stat(legacyOwnershipPath);
  recordings.metadata.set(legacyOwnershipPath, {
    bytes: legacyOwnershipStats.size,
    durationMs: 5000,
    sourceName: 'old RP4 metadata'
  });
  const legacyOwnershipListed = (await recordings.list()).find((entry) => (
    entry.filePath === legacyOwnershipPath
  ));
  let legacyOwnershipTrashCalled = false;
  const legacyOwnershipDeleted = await recordings.trashRecording(legacyOwnershipPath, {
    trash: async () => { legacyOwnershipTrashCalled = true; }
  });
  check('legacy metadata without an identity remains read-only even for a same-size file',
    legacyOwnershipListed?.managed === false
      && legacyOwnershipListed?.status === 'unmanaged'
      && legacyOwnershipDeleted === false
      && legacyOwnershipTrashCalled === false
      && recordings.metadata.get(legacyOwnershipPath)?.ownership === 'legacy-unverified');
  await fsp.rm(legacyOwnershipPath, { force: true });

  const optimizeOwnershipPath = path.join(RECORDINGS, 'optimize-ownership.mp4');
  const optimizeOwnershipReplacement = path.join(RECORDINGS, 'optimize-ownership-external.mp4');
  await fsp.copyFile(saved.filePath, optimizeOwnershipPath);
  const optimizeOwnershipManager = new RecordingManager({ settings, emit: () => {} });
  await optimizeOwnershipManager.setMetadata(optimizeOwnershipPath, {
    status: 'complete', bytes: (await fsp.stat(optimizeOwnershipPath)).size, durationMs: 5000
  });
  const originalOwnershipValidate = ffmpeg.validateMedia;
  const originalOwnershipRemux = ffmpeg.remux;
  let swappedDuringOptimize = false;
  ffmpeg.validateMedia = async () => {
    if (!swappedDuringOptimize) {
      swappedDuringOptimize = true;
      await fsp.writeFile(optimizeOwnershipReplacement, Buffer.from('external replacement'));
      await fsp.rm(optimizeOwnershipPath, { force: true });
      await fsp.rename(optimizeOwnershipReplacement, optimizeOwnershipPath);
    }
    return { durationMs: 5000, frameCount: 1 };
  };
  ffmpeg.remux = async () => { throw new Error('remux must not run after source replacement'); };
  optimizeOwnershipManager.enqueueOptimize(optimizeOwnershipPath, 5000);
  await optimizeOwnershipManager.optimizeDrainPromise;
  ffmpeg.validateMedia = originalOwnershipValidate;
  ffmpeg.remux = originalOwnershipRemux;
  const optimizeOwnershipText = await fsp.readFile(optimizeOwnershipPath, 'utf8');
  check('optimization never replaces an externally swapped source',
    swappedDuringOptimize && optimizeOwnershipText === 'external replacement'
      && !(await fsp.readdir(RECORDINGS)).some((name) => (
        name.startsWith('optimize-ownership.mp4.backup-')
      )));
  await fsp.rm(optimizeOwnershipPath, { force: true });

  const probe = await ffprobe(saved.filePath);
  check('saved file is readable H.264 MP4',
    probe.codec === 'h264' && /\bmp4\b/.test(probe.container || ''),
    `container=${probe.container} codec=${probe.codec} ${probe.width}x${probe.height}`);
  check('saved file reports a real duration', (probe.durationSec || 0) > 3,
    `${probe.durationSec}s`);
  check('reported duration excludes nothing unexpected',
    Math.abs((probe.durationSec || 0) - 5) < 1.5, `${probe.durationSec}s vs 5s`);

  // ---- native-frame uncompressed recording ------------------------------------
  const losslessMeta = {
    mode: 'window',
    modeLabel: '창 지정',
    sourceName: '무압축 테스트',
    format: 'avi',
    width: 64,
    height: 48,
    fps: 10,
    audioSampleRate: 48000,
    audioChannels: 2,
    lossless: true
  };
  const losslessSession = await recordings.startLossless(losslessMeta, {
    webContentsId: win.webContents.id
  });
  check('lossless session reserves exact BGRA frame size',
    losslessSession.frameBytes === 64 * 48 * 4, `${losslessSession.frameBytes} bytes`);
  for (let frameIndex = 0; frameIndex < 10; frameIndex += 1) {
    const frame = Buffer.alloc(64 * 48 * 4);
    for (let offset = 0; offset < frame.length; offset += 4) {
      frame[offset] = frameIndex * 20;
      frame[offset + 1] = (offset / 4) % 255;
      frame[offset + 2] = 255 - frameIndex * 20;
      frame[offset + 3] = 255;
    }
    await recordings.writeLosslessFrame({ sessionId: losslessSession.sessionId, buffer: frame }, {
      webContentsId: win.webContents.id
    });
  }
  await recordings.writeLosslessAudio({
    sessionId: losslessSession.sessionId,
    // Deliberately only 100 ms of PCM for a one-second video. The finalizer must
    // pad silence instead of truncating the remaining nine video frames.
    buffer: Buffer.alloc(4800 * 2 * 2)
  }, { webContentsId: win.webContents.id });
  const losslessSaved = await recordings.stopLossless({
    sessionId: losslessSession.sessionId,
    durationMs: 1000
  }, { webContentsId: win.webContents.id });
  const losslessProbe = await ffprobe(losslessSaved.filePath);
  check('uncompressed lossless AVI is readable raw video',
    losslessSaved.name.endsWith('.avi')
      && losslessProbe.codec === 'rawvideo'
      && losslessProbe.width === 64
      && losslessProbe.height === 48,
    `container=${losslessProbe.container} codec=${losslessProbe.codec}`);
  check('lossless AVI audio is uncompressed PCM',
    losslessProbe.audioCodec === 'pcm_s16le', `audio=${losslessProbe.audioCodec}`);
  check('short PCM is padded without truncating complete video frames',
    (losslessProbe.durationSec || 0) >= 0.85
      && recordings.metadata.get(losslessSaved.filePath)?.audioPadded === true,
    `duration=${losslessProbe.durationSec}s`);
  const verifiedLossless = await ffmpeg.validateMedia(losslessSaved.filePath, {
    expectedDurationMs: 1000,
    expectedFrames: 10,
    requireAudio: true
  });
  check('lossless validation decodes video and required audio end-to-end',
    verifiedLossless.frameCount === 10 && verifiedLossless.durationMs >= 850,
    `${verifiedLossless.frameCount} frames, ${verifiedLossless.durationMs}ms`);
  check('lossless temporary frame files are removed after save',
    fs.readdirSync(settings.tempDir).every((name) => !name.includes('.lossless.')));
  check('lossless AVI is atomically committed without a staging artifact',
    fs.readdirSync(settings.tempDir).every((name) => !name.includes('lossless-finalizing')));

  const largeFrameSession = await recordings.startLossless({
    ...losslessMeta,
    width: 7680,
    height: 4320
  }, { webContentsId: win.webContents.id });
  const emptyLargeFrameStop = await recordings.stopLossless({
    sessionId: largeFrameSession.sessionId
  }, { webContentsId: win.webContents.id });
  check('8K lossless mode starts with a one-frame backpressure budget instead of refusing',
    largeFrameSession.frameBytes > 64 * 1024 * 1024
      && largeFrameSession.frameBytes <= largeFrameSession.maxFrameBytes
      && largeFrameSession.maxInFlightFrames === 1
      && emptyLargeFrameStop === null,
    `${Math.round(largeFrameSession.frameBytes / 1024 / 1024)}MiB, inFlight=${largeFrameSession.maxInFlightFrames}`);

  const unknownAvi = path.join(RECORDINGS, 'external-unindexed.avi');
  await fsp.copyFile(losslessSaved.filePath, unknownAvi);
  const unknownListed = (await recordings.list()).find((entry) => entry.filePath === unknownAvi);
  check('metadata-less external AVI is listed as unmanaged read-only media',
    unknownListed?.managed === false
      && unknownListed?.status === 'unmanaged' && unknownListed?.outcome === 'unmanaged');
  await fsp.rm(unknownAvi, { force: true });

  const staleFinalizingId = crypto.randomUUID();
  const staleFinalizingPath = path.join(
    settings.tempDir,
    `rp4-${staleFinalizingId}.lossless-finalizing.avi`
  );
  await fsp.copyFile(losslessSaved.filePath, staleFinalizingPath);
  const staleFinalizingSweep = await recordings.sweepTempDir();
  const recoveredFinalizing = staleFinalizingSweep.recovered.find((filePath) => (
    path.basename(filePath).includes(staleFinalizingId.slice(0, 8))
  ));
  check('orphaned finalizing AVI is recovered with an explicit unverified status',
    Boolean(recoveredFinalizing)
      && recordings.metadata.get(recoveredFinalizing)?.status === 'unverified'
      && !fs.existsSync(staleFinalizingPath),
    recoveredFinalizing ? path.basename(recoveredFinalizing) : 'none');

  const journalCollisionId = crypto.randomUUID();
  const journalCollisionTarget = path.join(RECORDINGS, `lossless-journal-${journalCollisionId}.avi`);
  const journalCollisionFinalizing = path.join(
    settings.tempDir,
    `rp4-${journalCollisionId}.lossless-finalizing.avi`
  );
  const journalCollisionManifest = path.join(
    settings.tempDir,
    `rp4-${journalCollisionId}.lossless.json`
  );
  await fsp.copyFile(losslessSaved.filePath, journalCollisionTarget);
  await fsp.copyFile(losslessSaved.filePath, journalCollisionFinalizing);
  const journalCollisionStats = await fsp.stat(journalCollisionFinalizing);
  await fsp.writeFile(journalCollisionManifest, JSON.stringify({
    version: 3,
    state: 'ready-to-commit',
    targetName: path.basename(journalCollisionTarget),
    durationMs: 1000,
    frameCount: 10,
    meta: losslessMeta,
    stagedIdentity: {
      size: journalCollisionStats.size,
      dev: String(journalCollisionStats.dev),
      ino: String(journalCollisionStats.ino)
    }
  }));
  const journalCollisionSweep = await recordings.sweepTempDir();
  const journalCollisionRecovered = journalCollisionSweep.recovered.find((filePath) => (
    path.basename(filePath) === `lossless-journal-${journalCollisionId} (2).avi`
  ));
  check('lossless journal preserves a mismatched existing target and commits a numbered copy',
    fs.existsSync(journalCollisionTarget)
      && Boolean(journalCollisionRecovered)
      && !fs.existsSync(journalCollisionManifest));

  const invalidSession = await recordings.start(meta, { webContentsId: win.webContents.id });
  await recordings.write({
    sessionId: invalidSession.sessionId,
    buffer: Buffer.alloc(4096, 0xaa)
  }, { webContentsId: win.webContents.id });
  const invalidSaved = await recordings.stop({
    sessionId: invalidSession.sessionId,
    durationMs: 1000
  }, { webContentsId: win.webContents.id });
  const invalidDeadline = Date.now() + 5000;
  while (recordings.metadata.get(invalidSaved.filePath)?.status === 'verifying'
    && Date.now() < invalidDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  check('invalid direct recording is not classified complete',
    recordings.metadata.get(invalidSaved.filePath)?.status === 'invalid');

  const audioOnlyPath = path.join(SANDBOX, 'audio-only.mp4');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '0.4', '-c:a', 'aac', audioOnlyPath
  ]);
  let audioOnlyRejected = false;
  try {
    await ffmpeg.validateMedia(audioOnlyPath);
  } catch {
    audioOnlyRejected = true;
  }
  check('recording validation rejects audio-only output', audioOnlyRejected);

  const videoOnlyPath = path.join(SANDBOX, 'video-only.avi');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=10',
    '-t', '0.4', '-c:v', 'rawvideo', videoOnlyPath
  ]);
  let missingRequiredAudioRejected = false;
  try {
    await ffmpeg.validateMedia(videoOnlyPath, { requireAudio: true });
  } catch {
    missingRequiredAudioRejected = true;
  }
  check('recording validation rejects missing required audio', missingRequiredAudioRejected);

  const expectedAudioPath = path.join(RECORDINGS, 'expected-audio-missing.avi');
  await fsp.copyFile(videoOnlyPath, expectedAudioPath);
  const expectedAudioManager = new RecordingManager({ settings, emit: () => {} });
  await expectedAudioManager.setMetadata(expectedAudioPath, {
    status: 'verifying',
    durationMs: 400,
    hasSystemAudio: true,
    bytes: (await fsp.stat(expectedAudioPath)).size
  });
  await expectedAudioManager.enqueueVerification(expectedAudioPath, 400, false, true);
  check('a recording that captured audio is not marked complete when its audio stream disappears',
    expectedAudioManager.metadata.get(expectedAudioPath)?.status === 'invalid');
  await fsp.rm(expectedAudioPath, { force: true });

  const overlongPath = path.join(SANDBOX, 'overlong.mp4');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=10',
    '-t', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', overlongPath
  ]);
  let overlongRejected = false;
  try {
    await ffmpeg.validateMedia(overlongPath, {
      expectedDurationMs: 1000,
      maxDurationRatio: 1.05
    });
  } catch {
    overlongRejected = true;
  }
  check('media validation rejects output longer than the requested clip boundary', overlongRejected);

  recordings.optimizeQueue.push({ filePath: 'pending-test.mp4', durationMs: 1 });
  check('pending optimization blocks recording-folder mutation', recordings.hasPendingFileMutations());
  recordings.optimizeQueue.pop();

  const concurrentStarts = await Promise.allSettled([
    recordings.start(meta, { webContentsId: win.webContents.id }),
    recordings.start(meta, { webContentsId: win.webContents.id })
  ]);
  const concurrentSuccesses = concurrentStarts.filter((result) => result.status === 'fulfilled');
  check('simultaneous starts reserve the renderer atomically',
    concurrentSuccesses.length === 1 && concurrentStarts.filter((result) => result.status === 'rejected').length === 1);
  if (concurrentSuccesses[0]) {
    await recordings.stop({ sessionId: concurrentSuccesses[0].value.sessionId });
  }

  // ---- unique file names --------------------------------------------------------
  const first = await recordings.start(meta, { webContentsId: win.webContents.id });
  await recordings.write({ sessionId: first.sessionId, buffer: recorded.buffers[0] },
    { webContentsId: win.webContents.id });
  await recordings.write({ sessionId: first.sessionId, buffer: recorded.buffers[1] },
    { webContentsId: win.webContents.id });
  const savedA = await recordings.stop({ sessionId: first.sessionId, durationMs: 1000 });

  const second = await recordings.start(meta, { webContentsId: win.webContents.id });
  await recordings.write({ sessionId: second.sessionId, buffer: recorded.buffers[0] },
    { webContentsId: win.webContents.id });
  await recordings.write({ sessionId: second.sessionId, buffer: recorded.buffers[1] },
    { webContentsId: win.webContents.id });
  const savedB = await recordings.stop({ sessionId: second.sessionId, durationMs: 1000 });

  check('same-second recordings get distinct files',
    Boolean(savedA && savedB) && savedA.filePath !== savedB.filePath,
    `${savedA?.name} vs ${savedB?.name}`);
  check('both same-second files still exist',
    fs.existsSync(savedA.filePath) && fs.existsSync(savedB.filePath));

  // Main-process ordering must remain correct even when callers do not await each write
  // before asking to stop the session.
  const raced = await recordings.start(meta, { webContentsId: win.webContents.id });
  const racedWrites = recorded.buffers.map((buffer) => recordings.write(
    { sessionId: raced.sessionId, buffer },
    { webContentsId: win.webContents.id }
  ));
  const racedStop = recordings.stop({ sessionId: raced.sessionId, durationMs: 5000 }, {
    webContentsId: win.webContents.id
  });
  await Promise.all(racedWrites);
  const racedSaved = await racedStop;
  const racedProbe = await ffprobe(racedSaved.filePath);
  check('concurrent writes finish before stop closes the file',
    racedProbe.codec === 'h264' && (racedProbe.durationSec || 0) > 3,
    `codec=${racedProbe.codec} duration=${racedProbe.durationSec}s`);

  // Once a session is marked failed, ordinary writes stop but the terminal
  // dataavailable Blob is still accepted as a best-effort salvage.
  const failedSession = await recordings.start(meta, { webContentsId: win.webContents.id });
  await recordings.write({ sessionId: failedSession.sessionId, buffer: recorded.buffers[0] },
    { webContentsId: win.webContents.id });
  recordings.sessions.get(failedSession.sessionId).failed = 'simulated recording failure';
  let failedWriteRejected = false;
  try {
    await recordings.write({ sessionId: failedSession.sessionId, buffer: recorded.buffers[1] },
      { webContentsId: win.webContents.id });
  } catch {
    failedWriteRejected = true;
  }
  const terminalWrite = await recordings.write({
    sessionId: failedSession.sessionId,
    buffer: recorded.buffers[1],
    terminal: true
  }, { webContentsId: win.webContents.id });
  const failedSaved = await recordings.stop({ sessionId: failedSession.sessionId, durationMs: 1000 });
  check('failed session rejects non-terminal writes', failedWriteRejected);
  check('failed session preserves terminal chunk',
    terminalWrite.bytes === recorded.buffers[0].length + recorded.buffers[1].length
      && failedSaved?.status === 'partial');

  const boundedRecordings = new RecordingManager({
    settings,
    emit: () => {},
    maxSessionQueuedBytes: 1024
  });
  const bounded = await boundedRecordings.start(meta, { webContentsId: win.webContents.id + 500 });
  const boundedSession = boundedRecordings.sessions.get(bounded.sessionId);
  const originalBoundedWrite = boundedSession.handle.write.bind(boundedSession.handle);
  let releaseBoundedWrite;
  boundedSession.handle.write = (...args) => new Promise((resolve, reject) => {
    releaseBoundedWrite = () => originalBoundedWrite(...args).then(resolve, reject);
  });
  const queuedWrite = boundedRecordings.write({
    sessionId: bounded.sessionId,
    buffer: Buffer.alloc(800, 0x11)
  }, { webContentsId: win.webContents.id + 500 });
  await new Promise((resolve) => setImmediate(resolve));
  let queueLimitRejected = false;
  try {
    await boundedRecordings.write({
      sessionId: bounded.sessionId,
      buffer: Buffer.alloc(800, 0x22)
    }, { webContentsId: win.webContents.id + 500 });
  } catch {
    queueLimitRejected = true;
  }
  releaseBoundedWrite();
  await queuedWrite;
  await boundedRecordings.stop({ sessionId: bounded.sessionId }, {
    webContentsId: win.webContents.id + 500
  });
  check('main recording queue enforces a total byte limit', queueLimitRejected);

  // Chromium may fall back to Matroska H.264 + Opus. MP4 keeps the video bitstream but
  // must convert Opus audio to AAC for broad player compatibility.
  const opusInput = path.join(SANDBOX, 'h264-opus.mkv');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=30',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
    '-t', '1.2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'libopus',
    opusInput
  ]);
  const fallbackMeta = {
    ...meta,
    mimeType: 'video/x-matroska;codecs=avc1,opus',
    width: 320,
    height: 180
  };
  const fallbackSession = await recordings.start(fallbackMeta, { webContentsId: win.webContents.id });
  await recordings.write({
    sessionId: fallbackSession.sessionId,
    buffer: await fsp.readFile(opusInput)
  }, { webContentsId: win.webContents.id });
  const fallbackSaved = await recordings.stop({
    sessionId: fallbackSession.sessionId,
    durationMs: 1200
  });
  const fallbackProbe = await ffprobe(fallbackSaved.filePath);
  check('H.264 Opus fallback becomes H.264 AAC MP4',
    fallbackProbe.codec === 'h264'
      && fallbackProbe.audioCodec === 'aac'
      && /\bmp4\b/.test(fallbackProbe.container || ''),
    `video=${fallbackProbe.codec} audio=${fallbackProbe.audioCodec} container=${fallbackProbe.container}`);

  // ---- clip mode: complete MediaRecorder epoch ----------------------------------
  // Production keeps complete epochs so an exact trim always has the preceding keyframe.
  const clipBuffers = [...recorded.buffers];
  const clipStarted = Date.now();
  const clipMeta = {
    ...meta,
    modeLabel: '전체 화면 클립',
    durationMs: 2000,
    trimRecentMs: 2000,
    trimEndOffsetMs: 0,
    clip: true
  };
  const clipSession = await recordings.start(clipMeta, { webContentsId: win.webContents.id });
  for (const buffer of clipBuffers) {
    await recordings.write({ sessionId: clipSession.sessionId, buffer }, {
      webContentsId: win.webContents.id
    });
  }
  const clip = await recordings.stop({
    sessionId: clipSession.sessionId,
    durationMs: 2000,
    meta: clipMeta
  }, {
    webContentsId: win.webContents.id
  });
  const clipMs = Date.now() - clipStarted;

  check('clip saved', Boolean(clip) && !clip?.conversionError,
    `${clip?.name} in ${clipMs} ms${clip?.conversionError ? `: ${clip.conversionError}` : ''}`);
  check('clip is .mp4', clip?.name?.toLowerCase().endsWith('.mp4') === true);
  const clipProbe = await ffprobe(clip.filePath);
  check('clip is decodable H.264', clipProbe.codec === 'h264', `codec=${clipProbe.codec}`);
  // The stream copy exists to normalize a spliced clip back to a zero start time.
  check('clip starts at zero after normalization', (clipProbe.startSec ?? 1) < 0.1,
    `start=${clipProbe.startSec}`);
  check('clip save stays fast', clipMs < 5000, `${clipMs} ms`);

  const secondEpoch = await recordChunks(win, { seconds: 3, timeslice: 1000 });
  const segmentedMeta = {
    ...clipMeta,
    durationMs: 8000,
    trimRecentMs: 8000,
    segmentedClip: true
  };
  const segmentedSession = await recordings.start(segmentedMeta, {
    webContentsId: win.webContents.id
  });
  for (const buffer of recorded.buffers) {
    await recordings.write({ sessionId: segmentedSession.sessionId, segmentIndex: 0, buffer }, {
      webContentsId: win.webContents.id
    });
  }
  for (const buffer of secondEpoch.buffers) {
    await recordings.write({ sessionId: segmentedSession.sessionId, segmentIndex: 1, buffer }, {
      webContentsId: win.webContents.id
    });
  }
  const segmentedClip = await recordings.stop({
    sessionId: segmentedSession.sessionId,
    durationMs: 8000,
    meta: segmentedMeta
  }, { webContentsId: win.webContents.id });
  const segmentedProbe = await ffprobe(segmentedClip.filePath);
  check('rolling clip epochs concatenate into one decodable clip',
    segmentedProbe.codec === 'h264' && (segmentedProbe.durationSec || 0) > 6,
    `codec=${segmentedProbe.codec} duration=${segmentedProbe.durationSec}s`);
  check('clip concatenation emits shutdown-visible progress',
    emittedRecordingEvents.some((entry) => (
      entry.channel === 'recording:convert-progress'
        && entry.payload?.phase === 'clip-concat'
        && Number(entry.payload?.ratio) >= 0
    )));

  const genericMeta = { ...clipMeta, mimeType: 'video/mp4' };
  const genericSession = await recordings.start(genericMeta, { webContentsId: win.webContents.id });
  for (const buffer of recorded.buffers) {
    await recordings.write({ sessionId: genericSession.sessionId, buffer }, {
      webContentsId: win.webContents.id
    });
  }
  const genericClip = await recordings.stop({
    sessionId: genericSession.sessionId,
    durationMs: 2000,
    meta: genericMeta
  }, { webContentsId: win.webContents.id });
  const genericProbe = await ffprobe(genericClip.filePath);
  check('generic video/mp4 H.264 clip remains lossless and decodable',
    genericProbe.codec === 'h264' && (genericProbe.durationSec || 0) > 1,
    `codec=${genericProbe.codec} duration=${genericProbe.durationSec}s`);

  // A user-selected recordings folder is not app-owned. Even UUID-looking old optimizer
  // artifacts are preserved unless a future durable journal proves their ownership.
  const userBackupName = path.join(RECORDINGS, 'normal.backup-user.mp4');
  await fsp.copyFile(saved.filePath, userBackupName);
  const recoveryUuid = crypto.randomUUID();
  const trueBackup = path.join(RECORDINGS, `restored.mp4.backup-${recoveryUuid}`);
  const restoredTarget = path.join(RECORDINGS, 'restored.mp4');
  await fsp.copyFile(saved.filePath, trueBackup);
  const reconciliation = await recordings.reconcileRecordingsDir();
  check('ordinary backup-like recording name is preserved', fs.existsSync(userBackupName));
  check('un-journaled UUID-suffixed optimization backup is preserved',
    reconciliation.restored === 0 && !fs.existsSync(restoredTarget) && fs.existsSync(trueBackup));

  const visibleCorruptOriginal = path.join(RECORDINGS, 'visible-corrupt.mp4');
  const visibleRecoveryArtifact = `${visibleCorruptOriginal}.backup-${crypto.randomUUID()}`;
  await fsp.writeFile(visibleCorruptOriginal, Buffer.alloc(1024, 0x41));
  await fsp.copyFile(saved.filePath, visibleRecoveryArtifact);
  const visibleRecovery = await recordings.reconcileRecordingsDir();
  check('un-journaled recovery-like files are never replaced or renamed',
    visibleRecovery.restored === 0
      && visibleRecovery.preservedCorrupt === 0
      && fs.existsSync(visibleCorruptOriginal)
      && fs.existsSync(visibleRecoveryArtifact));
  await fsp.rm(visibleCorruptOriginal, { force: true });
  await fsp.rm(visibleRecoveryArtifact, { force: true });

  const rollbackOriginal = path.join(RECORDINGS, 'rollback-restored.mp4');
  const rollbackArtifact = `${rollbackOriginal}.backup-${crypto.randomUUID()}`;
  const corruptOriginalBytes = Buffer.alloc(1024, 0x5a);
  await fsp.writeFile(rollbackOriginal, corruptOriginalBytes);
  await fsp.copyFile(saved.filePath, rollbackArtifact);
  const rollbackManager = new RecordingManager({
    settings,
    emit: () => {},
    move: async (from, to) => {
      if (from === rollbackArtifact && to === rollbackOriginal) {
        const error = new Error('simulated second move failure');
        error.code = 'EACCES';
        throw error;
      }
      await fsp.rename(from, to);
    }
  });
  const rollbackReconciliation = await rollbackManager.reconcileRecordingsDir();
  check('reconciliation never enters an un-journaled replacement transaction',
    rollbackReconciliation.failed.length === 0
      && fs.existsSync(rollbackOriginal)
      && fs.existsSync(rollbackArtifact)
      && (await fsp.readFile(rollbackOriginal)).equals(corruptOriginalBytes));
  check('un-journaled recovery leaves no hidden corrupt-name artifact',
    !(await fsp.readdir(RECORDINGS)).some((name) => (
      name.startsWith('rollback-restored.mp4.corrupt-')
    )));
  await fsp.rm(rollbackOriginal, { force: true });
  await fsp.rm(rollbackArtifact, { force: true });

  const ordinaryOptimizingName = path.join(RECORDINGS, 'user-video.mp4.optimizing.mp4');
  await fsp.copyFile(saved.filePath, ordinaryOptimizingName);
  const reconciliation2 = await recordings.reconcileRecordingsDir();
  check('ordinary optimizing-like recording name is preserved',
    reconciliation2.removed === 0 && reconciliation2.restored === 0
      && fs.existsSync(ordinaryOptimizingName));

  // ---- metadata survives a restart ---------------------------------------------
  const revived = new RecordingManager({ settings, emit: () => {} });
  await revived.loadIndex();
  const listed = await revived.list();
  const match = listed.find((item) => item.filePath === saved.filePath);
  check('recording index persists metadata across restart',
    Boolean(match) && match.durationMs > 0 && match.width === 1280,
    `duration=${match?.durationMs} ${match?.width}x${match?.height}`);
  await revived.setMetadata(saved.filePath, {
    ...revived.metadata.get(saved.filePath),
    status: 'verifying'
  });
  const resumed = new RecordingManager({ settings, emit: () => {} });
  await resumed.loadIndex();
  const resumedCount = await resumed.resumePendingMediaJobs();
  const resumeDeadline = Date.now() + 5000;
  while (resumed.metadata.get(saved.filePath)?.status === 'verifying'
    && Date.now() < resumeDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  check('verifying media resumes validation after restart',
    resumedCount === 1 && resumed.metadata.get(saved.filePath)?.status === 'complete');
  const thumbnail = await revived.thumbnail(saved.filePath);
  check('recent recording thumbnail is generated',
    typeof thumbnail === 'string' && thumbnail.startsWith('data:image/jpeg;base64,'));

  const deleteTarget = path.join(RECORDINGS, 'delete-with-readers.mp4');
  await fsp.copyFile(saved.filePath, deleteTarget);
  const deleteEvents = [];
  const deleteManager = new RecordingManager({
    settings,
    emit: (channel, payload) => deleteEvents.push({ channel, payload })
  });
  await deleteManager.setMetadata(deleteTarget, {
    status: 'verifying', durationMs: 5000, format: 'mp4'
  });
  const originalDeleteValidate = ffmpeg.validateMedia;
  const originalDeleteThumbnail = ffmpeg.createThumbnail;
  const originalDeleteCancel = ffmpeg.cancel;
  const pendingReaders = new Map();
  ffmpeg.validateMedia = (_filePath, options = {}) => new Promise((resolve, reject) => {
    pendingReaders.set(options.jobId, { resolve, reject });
  });
  ffmpeg.createThumbnail = (_filePath, _output, options = {}) => new Promise((resolve, reject) => {
    pendingReaders.set(options.jobId, { resolve, reject });
  });
  ffmpeg.cancel = async (jobId) => {
    const pending = pendingReaders.get(jobId);
    if (!pending) return false;
    const error = new Error('cancelled for delete');
    error.code = 'CANCELLED';
    pending.reject(error);
    pendingReaders.delete(jobId);
    return true;
  };
  const deletingVerification = deleteManager.enqueueVerification(deleteTarget, 5000);
  const deletingThumbnail = deleteManager.thumbnail(deleteTarget).catch(() => null);
  const deleteReaderDeadline = Date.now() + 1000;
  while (pendingReaders.size < 2 && Date.now() < deleteReaderDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const deletedWithReaders = await deleteManager.trashRecording(deleteTarget, {
    trash: (target) => fsp.rm(target, { force: true })
  });
  await Promise.allSettled([deletingVerification, deletingThumbnail]);
  ffmpeg.validateMedia = originalDeleteValidate;
  ffmpeg.createThumbnail = originalDeleteThumbnail;
  ffmpeg.cancel = originalDeleteCancel;
  check('deleting a recording cancels verification and thumbnail readers first',
    deletedWithReaders
      && !fs.existsSync(deleteTarget)
      && !deleteManager.metadata.has(deleteTarget)
      && !deleteEvents.some((entry) => entry.payload?.state === 'failed'));

  const oldFolderMetadata = path.join(`${RECORDINGS}-old`, 'old.mp4');
  recordings.metadata.set(oldFolderMetadata, { durationMs: 1234 });
  await recordings.list();
  check('listing current folder keeps similarly prefixed folder metadata',
    recordings.metadata.has(oldFolderMetadata));

  const junctionLikeManager = new RecordingManager({
    settings: { recordingsDir: 'C:\\RP4-recordings-link' },
    emit: () => {}
  });
  junctionLikeManager.metadata.set('C:\\RP4-recordings-link\\managed.mp4', { durationMs: 1 });
  check('metadata resolves a real junction target to its configured recording path',
    junctionLikeManager.metadata.get('D:\\real-recordings\\managed.mp4')?.durationMs === 1);
  check('junction aliases share one background-work key',
    recordingWorkKey('C:\\RP4-recordings-link\\managed.mp4')
      === recordingWorkKey('D:\\real-recordings\\managed.mp4'));

  const junctionJobManager = new RecordingManager({
    settings: {
      recordingsDir: 'C:\\RP4-recordings-link',
      value: { optimizeMp4: false }
    },
    emit: () => {}
  });
  const originalJunctionValidate = ffmpeg.validateMedia;
  const originalJunctionCancel = ffmpeg.cancel;
  let junctionJobId = null;
  let rejectJunctionValidation = null;
  ffmpeg.validateMedia = (_filePath, options = {}) => new Promise((_resolve, reject) => {
    junctionJobId = options.jobId;
    rejectJunctionValidation = reject;
  });
  ffmpeg.cancel = async (jobId) => {
    if (jobId !== junctionJobId || !rejectJunctionValidation) return false;
    const error = new Error('cancelled through junction alias');
    error.code = 'CANCELLED';
    rejectJunctionValidation(error);
    return true;
  };
  const junctionVerification = junctionJobManager.enqueueVerification(
    'C:\\RP4-recordings-link\\managed.mp4',
    1
  );
  const junctionJobDeadline = Date.now() + 1000;
  while (!junctionJobId && Date.now() < junctionJobDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const junctionCancelled = await junctionJobManager.cancelVerification(
    'D:\\real-recordings\\managed.mp4'
  );
  await junctionVerification;
  ffmpeg.validateMedia = originalJunctionValidate;
  ffmpeg.cancel = originalJunctionCancel;
  check('deleting through a junction alias cancels the matching verification job',
    Boolean(junctionJobId) && junctionCancelled && junctionJobManager.verificationJobs.size === 0);

  const { resolveRecordingMediaFile } = require('../src/main/ipc');
  check('owned top-level media file passes IPC validation',
    await resolveRecordingMediaFile(RECORDINGS, saved.filePath) === await fsp.realpath(saved.filePath));
  const executable = path.join(RECORDINGS, 'not-a-recording.exe');
  await fsp.writeFile(executable, Buffer.from('MZ'));
  check('non-media file is rejected by IPC validation',
    await resolveRecordingMediaFile(RECORDINGS, executable) === null);
  const nestedDir = path.join(RECORDINGS, 'nested');
  await fsp.mkdir(nestedDir, { recursive: true });
  const nestedMedia = path.join(nestedDir, 'nested.mp4');
  await fsp.copyFile(saved.filePath, nestedMedia);
  check('nested media file is rejected by IPC validation',
    await resolveRecordingMediaFile(RECORDINGS, nestedMedia) === null);

  // A startup sweep can perform validation/remuxing asynchronously. It must hold the
  // original folder lease until every resulting file mutation has completed.
  const recoverySnapshotSource = path.join(SANDBOX, 'recovery-snapshot-source');
  const recoverySnapshotDestination = path.join(SANDBOX, 'recovery-snapshot-destination');
  await Promise.all([
    paths.ensureRecordingDirs(recoverySnapshotSource),
    paths.ensureRecordingDirs(recoverySnapshotDestination)
  ]);
  const recoverySnapshotSettings = {
    recordingsDir: recoverySnapshotSource,
    value: { optimizeMp4: false },
    get tempDir() { return paths.tempDirFor(this.recordingsDir); }
  };
  const recoverySnapshotManager = new RecordingManager({
    settings: recoverySnapshotSettings,
    emit: () => {}
  });
  const recoverySnapshotOrphan = path.join(
    paths.tempDirFor(recoverySnapshotSource),
    `rp4-${crypto.randomUUID()}.part.mp4`
  );
  await fsp.copyFile(saved.filePath, recoverySnapshotOrphan);
  const originalSnapshotValidate = ffmpeg.validateMedia;
  let releaseSnapshotValidation;
  ffmpeg.validateMedia = () => new Promise((resolve) => { releaseSnapshotValidation = resolve; });
  const snapshotSweepPromise = recoverySnapshotManager.sweepTempDir();
  const snapshotDeadline = Date.now() + 1000;
  while (!releaseSnapshotValidation && Date.now() < snapshotDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!releaseSnapshotValidation) throw new Error('recovery validation did not start');
  const folderMutationBlockedByRecovery = recoverySnapshotManager.hasPendingFileMutations();
  recoverySnapshotSettings.recordingsDir = recoverySnapshotDestination;
  releaseSnapshotValidation({ durationMs: 5000, frameCount: 1 });
  const snapshotSweep = await snapshotSweepPromise;
  ffmpeg.validateMedia = originalSnapshotValidate;
  check('recovery holds the original folder and blocks path changes until completion',
    folderMutationBlockedByRecovery
      && snapshotSweep.recovered.length === 1
      && path.dirname(snapshotSweep.recovered[0]) === recoverySnapshotSource
      && !fs.existsSync(recoverySnapshotOrphan));

  // A newly created staging file must wait behind an active recovery sweep. This fixes
  // the historical open(temp) → sessions.set gap where sweep could salvage a live take.
  const mutationGateDir = path.join(SANDBOX, 'mutation-gate-recordings');
  await paths.ensureRecordingDirs(mutationGateDir);
  const mutationGateSettings = {
    recordingsDir: mutationGateDir,
    value: { optimizeMp4: false },
    get tempDir() { return paths.tempDirFor(this.recordingsDir); }
  };
  const mutationGateManager = new RecordingManager({ settings: mutationGateSettings, emit: () => {} });
  const mutationGateOrphan = path.join(
    paths.tempDirFor(mutationGateDir),
    `rp4-${crypto.randomUUID()}.part.mp4`
  );
  await fsp.copyFile(saved.filePath, mutationGateOrphan);
  const originalGateValidate = ffmpeg.validateMedia;
  let releaseGateValidation;
  ffmpeg.validateMedia = () => new Promise((resolve) => { releaseGateValidation = resolve; });
  const gateSweep = mutationGateManager.sweepTempDir();
  const gateDeadline = Date.now() + 1000;
  while (!releaseGateValidation && Date.now() < gateDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!releaseGateValidation) throw new Error('mutation-gate recovery validation did not start');
  const gatedStart = mutationGateManager.start({
    mode: 'screen', modeLabel: 'gate', sourceName: 'gate', format: 'mp4', mimeType: recorded.mime
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  const startWaitedForRecovery = mutationGateManager.sessions.size === 0;
  releaseGateValidation({ durationMs: 5000, frameCount: 1 });
  await gateSweep;
  const gatedSession = await gatedStart;
  await mutationGateManager.stop({ sessionId: gatedSession.sessionId });
  ffmpeg.validateMedia = originalGateValidate;
  check('recording start waits for an active recovery sweep', startWaitedForRecovery);

  // ---- orphaned temp files are recovered, not lost ------------------------------
  const orphan = path.join(settings.tempDir, `rp4-${crypto.randomUUID()}.part.mp4`);
  await fsp.writeFile(orphan, Buffer.concat([recorded.buffers[0], recorded.buffers[1]]));
  const sweep = await recordings.sweepTempDir();
  check('orphaned temp recording is recovered', sweep.recovered.length === 1,
    sweep.recovered[0] ? path.basename(sweep.recovered[0]) : 'none');
  check('recovered file left the temp folder', !fs.existsSync(orphan));

  const orphanLosslessId = crypto.randomUUID();
  const orphanLosslessRaw = path.join(settings.tempDir, `rp4-${orphanLosslessId}.lossless.raw`);
  const orphanLosslessAudio = path.join(settings.tempDir, `rp4-${orphanLosslessId}.lossless.pcm`);
  const orphanLosslessManifest = path.join(settings.tempDir, `rp4-${orphanLosslessId}.lossless.json`);
  await fsp.writeFile(orphanLosslessRaw, Buffer.alloc(64 * 48 * 4 * 5, 0x7f));
  await fsp.writeFile(orphanLosslessAudio, Buffer.alloc(0));
  await fsp.writeFile(orphanLosslessManifest, JSON.stringify({
    version: 1,
    sessionId: orphanLosslessId,
    width: 64,
    height: 48,
    fps: 10,
    audioSampleRate: 48000,
    audioChannels: 2,
    meta: { mode: 'window', sourceName: 'recovery test', lossless: true }
  }));
  const losslessSweep = await recordings.sweepTempDir();
  const recoveredLossless = losslessSweep.recovered.find((filePath) => filePath.endsWith('.avi'));
  const recoveredLosslessProbe = recoveredLossless ? await ffprobe(recoveredLossless) : null;
  check('orphaned native frames recover into a partial AVI',
    recoveredLosslessProbe?.codec === 'rawvideo'
      && !fs.existsSync(orphanLosslessRaw)
      && !fs.existsSync(orphanLosslessManifest),
    recoveredLossless ? path.basename(recoveredLossless) : 'none');

  const corruptOrphan = path.join(settings.tempDir, `rp4-${crypto.randomUUID()}.part.mp4`);
  await fsp.writeFile(corruptOrphan, Buffer.alloc(2048, 0xaa));
  const corruptSweep = await recordings.sweepTempDir();
  const corruptRecovered = corruptSweep.recovered[0];
  const corruptMeta = corruptRecovered ? recordings.metadata.get(corruptRecovered) : null;
  check('invalid orphan is preserved and explicitly classified partial',
    Boolean(corruptRecovered)
      && !fs.existsSync(corruptOrphan)
      && corruptMeta?.status === 'partial'
      && corruptMeta?.outcome === 'recovered-partial');

  const tiny = path.join(settings.tempDir, `rp4-${crypto.randomUUID()}.part.mp4`);
  await fsp.writeFile(tiny, Buffer.alloc(128));
  const unrelated = path.join(settings.tempDir, 'another-program.tmp');
  const unrelatedDir = path.join(settings.tempDir, 'another-program-cache');
  await fsp.writeFile(unrelated, Buffer.alloc(16));
  await fsp.mkdir(unrelatedDir);
  const sweep2 = await recordings.sweepTempDir();
  check('worthless temp scraps are cleaned up',
    sweep2.removed === 1 && !fs.existsSync(tiny));
  check('unrelated temp file is preserved', fs.existsSync(unrelated));
  check('unrelated temp directory is preserved', fs.existsSync(unrelatedDir));

  // ---- screenshots get unique names --------------------------------------------
  const png = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010806000000'
    + '1f15c4890000000a49444154789c6300010000050001',
    'hex'
  );
  const shotA = await recordings.saveScreenshot({ buffer: png });
  const shotB = await recordings.saveScreenshot({ buffer: png });
  check('screenshots in the same second do not overwrite',
    shotA.filePath !== shotB.filePath && fs.existsSync(shotA.filePath) && fs.existsSync(shotB.filePath),
    `${shotA.fileName} / ${shotB.fileName}`);
  check('screenshot writes leave no partial files',
    fs.readdirSync(settings.screenshotsDir).every((name) => !name.endsWith('.part')));

  const originalScreenshotWriter = recordings.performSaveScreenshot.bind(recordings);
  let releaseScreenshot;
  recordings.performSaveScreenshot = () => new Promise((resolve) => { releaseScreenshot = resolve; });
  const pendingScreenshot = recordings.saveScreenshot({ buffer: png });
  check('pending screenshot participates in shutdown state', recordings.hasPendingRecordings());
  releaseScreenshot({ filePath: shotA.filePath, fileName: shotA.fileName });
  await pendingScreenshot;
  recordings.performSaveScreenshot = originalScreenshotWriter;
  check('completed screenshot releases shutdown state', !recordings.hasPendingRecordings());

  // ---- background optimization never destroys the file -------------------------
  recordings.enqueueOptimize(saved.filePath, 5000);
  const optimizeDeadline = Date.now() + 20000;
  while ((recordings.optimizing || recordings.optimizeQueue.length > 0) && Date.now() < optimizeDeadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const afterOptimize = await ffprobe(saved.filePath);
  check('file still valid after background optimization',
    afterOptimize.codec === 'h264' && (afterOptimize.durationSec || 0) > 3,
    `codec=${afterOptimize.codec} duration=${afterOptimize.durationSec}s`);
  check('no .optimizing leftovers',
    fs.readdirSync(RECORDINGS).every((f) => (
      !/\.optimizing-[0-9a-f-]{36}\.mp4$/i.test(f)
    )));

  win.destroy();
}

app.whenReady().then(async () => {
  let fatal = null;
  try {
    await run();
  } catch (error) {
    fatal = error;
    process.stdout.write(`FATAL ${error?.stack || error}\n`);
  }

  const passed = results.filter((r) => r.passed).length;
  process.stdout.write(`\n${passed}/${results.length} checks passed\n`);

  try {
    const cleanupManifest = process.env.RP4_TEST_CLEANUP_MANIFEST;
    if (cleanupManifest) {
      fs.writeFileSync(cleanupManifest, JSON.stringify({ sandbox: SANDBOX }), 'utf8');
    } else {
      fs.rmSync(SANDBOX, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  } catch {
    // The OS will clean the temp directory eventually.
  }

  app.exit(failures > 0 || fatal ? 1 : 0);
});
