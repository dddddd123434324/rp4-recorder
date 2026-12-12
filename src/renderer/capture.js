'use strict';

/*
 * Capture pipeline: source streams, cropping, audio mixing and still frames.
 */
(function initCapture(RP4) {
  const { state, els, util } = RP4;
  const MAX_RENDERER_SCREENSHOT_PIXELS = 4096 * 2160;

  // Recording used to always produce VP8/WebM and then pay a full libx264 re-encode to
  // reach MP4. Chromium can emit H.264 straight into an MP4 container, so the preferred
  // types below let the recorder write the final file directly - the stop button no longer
  // waits on a conversion. Ordered most to least desirable.
  const MP4_DIRECT = [
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1.4D0028,mp4a.40.2',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4;codecs=avc1',
    'video/mp4'
  ];
  // Still H.264, wrong container: finishing only needs a stream copy, not a re-encode.
  const MP4_STREAM_COPY = [
    'video/x-matroska;codecs=avc1,opus',
    'video/webm;codecs=h264,opus',
    'video/webm;codecs=h264'
  ];
  const WEBM_DIRECT = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm'
  ];

  const CROP_POLL_MS = 500;

  function isSupported(mimeType) {
    try {
      return MediaRecorder.isTypeSupported(mimeType);
    } catch {
      return false;
    }
  }

  function firstSupported(list) {
    return list.find(isSupported) || null;
  }

  function describeMime(mimeType) {
    const value = String(mimeType || '').toLowerCase();
    const container = value.includes('video/mp4')
      ? 'mp4'
      : value.includes('x-matroska') ? 'mkv' : 'webm';
    const codec = (value.includes('avc1') || value.includes('h264'))
      ? 'h264'
      : value.includes('vp9') ? 'vp9' : value.includes('vp8') ? 'vp8' : 'unknown';
    return { container, codec };
  }

  /**
   * Chooses the recorder type for a requested output format and reports how the file will
   * be finished so the UI can be honest about it.
   */
  // H.264 levels as [level_idc, max macroblocks per second, max frame size in macroblocks].
  const H264_LEVELS = [
    [0x1E, 40500, 1620], [0x1F, 108000, 3600], [0x20, 216000, 5120],
    [0x28, 245760, 8192], [0x2A, 522240, 8704], [0x32, 589824, 22080],
    [0x33, 983040, 36864], [0x34, 2073600, 36864], [0x3C, 4177920, 139264],
    [0x3D, 8355840, 139264], [0x3E, 16711680, 139264]
  ];

  /** Lowest H.264 level that allows this frame size and rate, or 0 when unknown. */
  function h264LevelFor({ width, height, fps } = {}) {
    const w = Number(width);
    const h = Number(height);
    const rate = Number(fps);
    if (!(w > 0 && h > 0 && rate > 0)) return 0;
    const frameMbs = Math.ceil(w / 16) * Math.ceil(h / 16);
    const mbps = frameMbs * rate;
    const level = H264_LEVELS.find(([, maxMbps, maxFs]) => frameMbs <= maxFs && mbps <= maxMbps);
    return level ? level[0] : 0;
  }

  /**
   * MP4 candidates for one output size. The fixed avc1.640028 string is level 4.0, which
   * is below what 1080p60, 1440p60 or 1080p120 need; an encoder may then fall back to
   * software or produce an out-of-spec stream. Ask for the computed level first, then let
   * the browser choose ("avc1"), and keep the old fixed strings only as a last resort.
   */
  function mp4Candidates(output) {
    const level = h264LevelFor(output);
    if (!level) return MP4_DIRECT;
    const hex = level.toString(16).toUpperCase().padStart(2, '0');
    const computed = ['6400', '4D00', '4200'].map((profile) => (
      `video/mp4;codecs=avc1.${profile}${hex},mp4a.40.2`
    ));
    const generic = MP4_DIRECT.filter((type) => !/avc1\.[0-9A-F]{6}/i.test(type));
    const fixed = level <= 0x28 ? MP4_DIRECT.filter((type) => /avc1\.[0-9A-F]{6}/i.test(type)) : [];
    return [...new Set([...computed, ...fixed, ...generic])];
  }

  function pickRecorderMime(format, output = null) {
    if (format === 'webm') {
      const mimeType = firstSupported(WEBM_DIRECT);
      if (!mimeType) return null;
      return { mimeType, ...describeMime(mimeType), finish: 'direct' };
    }

    const direct = firstSupported(mp4Candidates(output || {}));
    if (direct) {
      return { mimeType: direct, ...describeMime(direct), finish: 'direct' };
    }

    const streamCopy = firstSupported(MP4_STREAM_COPY);
    if (streamCopy) {
      return { mimeType: streamCopy, ...describeMime(streamCopy), finish: 'stream-copy' };
    }

    const fallback = firstSupported(WEBM_DIRECT);
    if (!fallback) return null;
    return { mimeType: fallback, ...describeMime(fallback), finish: 'transcode' };
  }

  function supportsZeroCopyCrop() {
    return typeof window.MediaStreamTrackProcessor === 'function'
      && typeof window.MediaStreamTrackGenerator === 'function'
      && typeof window.VideoFrame === 'function';
  }

  async function getDesktopStream(source, {
    audio,
    mode = state.selectedMode,
    profile = RP4.profile.get()
  }) {
    // Crop modes discard part of the frame, so the source is requested at full detail and
    // the requested resolution is applied to the cropped output instead.
    const highDetail = source?.type === 'window' || mode === 'area';
    const video = {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: source.id,
        maxWidth: highDetail ? Math.max(profile.width, 3840) : profile.width,
        maxHeight: highDetail ? Math.max(profile.height, 2160) : profile.height,
        maxFrameRate: profile.fps
      }
    };

    if (!audio) {
      return {
        stream: await navigator.mediaDevices.getUserMedia({ audio: false, video }),
        requestedSystemAudio: false,
        hasSystemAudio: false
      };
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: source.id } },
        video
      });
      const hasSystemAudio = stream.getAudioTracks().length > 0;
      return {
        stream,
        requestedSystemAudio: true,
        hasSystemAudio,
        systemAudioUnavailable: !hasSystemAudio
      };
    } catch {
      // Chromium can only attach loopback audio to whole-screen sources, so window capture
      // falls back to video only.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
      return {
        stream,
        requestedSystemAudio: true,
        hasSystemAudio: false,
        systemAudioUnavailable: true
      };
    }
  }

  function alignRect(rect, frameWidth, frameHeight) {
    const maxWidth = util.makeEvenSize(frameWidth);
    const maxHeight = util.makeEvenSize(frameHeight);

    let width = util.makeEvenSize(util.clamp(rect.width, 2, maxWidth));
    let height = util.makeEvenSize(util.clamp(rect.height, 2, maxHeight));
    // visibleRect offsets must be even too, or chroma planes land on a half sample.
    const x = util.makeEvenOffset(util.clamp(rect.x, 0, maxWidth - width));
    const y = util.makeEvenOffset(util.clamp(rect.y, 0, maxHeight - height));

    if (x + width > frameWidth) width = util.makeEvenSize(frameWidth - x);
    if (y + height > frameHeight) height = util.makeEvenSize(frameHeight - y);

    return { x, y, width: Math.max(2, width), height: Math.max(2, height) };
  }

  function areaCropFor(frameWidth, frameHeight, selection = state.areaSelection) {
    return alignRect({
      x: selection.x * frameWidth,
      y: selection.y * frameHeight,
      width: selection.width * frameWidth,
      height: selection.height * frameHeight
    }, frameWidth, frameHeight);
  }

  function windowCropFor(crop, frameWidth, frameHeight) {
    if (!crop) return alignRect({ x: 0, y: 0, width: frameWidth, height: frameHeight }, frameWidth, frameHeight);
    const scaleX = frameWidth / Math.max(1, crop.frameWidth);
    const scaleY = frameHeight / Math.max(1, crop.frameHeight);
    return alignRect({
      x: crop.x * scaleX,
      y: crop.y * scaleY,
      width: crop.width * scaleX,
      height: crop.height * scaleY
    }, frameWidth, frameHeight);
  }

  /**
   * Keeps the window client rectangle up to date. The old code fetched it once per stream,
   * so moving or resizing the captured window left the crop pointing at the old position.
   * The main-process helper keeps a PowerShell host alive, making this poll cheap.
   */
  function startWindowCropPoller(sourceId, initialCrop) {
    const holder = { crop: initialCrop, stopped: false };

    const tick = async () => {
      if (holder.stopped) return;
      try {
        const next = await window.rp4.getWindowClientCrop(sourceId);
        if (next && !holder.stopped) holder.crop = next;
      } catch {
        // Keep the previous rectangle if a poll fails.
      }
      if (!holder.stopped) {
        holder.timer = window.setTimeout(tick, CROP_POLL_MS);
      }
    };

    holder.timer = window.setTimeout(tick, CROP_POLL_MS);
    holder.stop = () => {
      holder.stopped = true;
      window.clearTimeout(holder.timer);
    };
    return holder;
  }

  /** Output size honouring the requested resolution as an upper bound. */
  function computeOutputSize(cropWidth, cropHeight, profile) {
    if (profile.lossless) {
      return { width: util.makeEven(cropWidth), height: util.makeEven(cropHeight) };
    }
    const scale = Math.min(profile.width / cropWidth, profile.height / cropHeight, 1);
    if (scale >= 1) {
      return { width: util.makeEven(cropWidth), height: util.makeEven(cropHeight) };
    }
    return {
      width: util.makeEven(cropWidth * scale),
      height: util.makeEven(cropHeight * scale)
    };
  }

  /**
   * Where a crop lands on the fixed output. Normal recordings scale to fit and centre.
   * Lossless recordings never resample: the crop is drawn 1:1 from the top-left, cut off
   * or padded with black if the window has been resized since recording started.
   */
  function drawGeometry(crop, output, preserveScale) {
    if (preserveScale) {
      const width = Math.max(1, Math.min(crop.width, output.width));
      const height = Math.max(1, Math.min(crop.height, output.height));
      return {
        sx: crop.x, sy: crop.y, sw: width, sh: height,
        dx: 0, dy: 0, dw: width, dh: height
      };
    }
    const scale = Math.min(output.width / crop.width, output.height / crop.height);
    const dw = Math.max(1, Math.round(crop.width * scale));
    const dh = Math.max(1, Math.round(crop.height * scale));
    return {
      sx: crop.x, sy: crop.y, sw: crop.width, sh: crop.height,
      dx: Math.round((output.width - dw) / 2), dy: Math.round((output.height - dh) / 2), dw, dh
    };
  }

  /**
   * Crops (and if needed scales) a video track.
   *
   * Uses MediaStreamTrackProcessor so the work is driven by arriving frames rather than by
   * the rendering loop. The previous canvas + requestAnimationFrame implementation stopped
   * producing frames whenever the window was hidden, which broke area and window recording
   * the moment the user alt-tabbed away.
   *
   * The output size is fixed for the lifetime of the track: changing resolution mid-stream
   * would force the H.264 encoder to re-initialise.
   */
  function createProcessedTrack(videoTrack, { getCrop, output, preserveScale = false, onFailure = null }) {
    const processor = new window.MediaStreamTrackProcessor({ track: videoTrack });
    const generator = new window.MediaStreamTrackGenerator({ kind: 'video' });

    let canvas = null;
    let context = null;
    let stopped = false;
    let consecutiveFailures = 0;
    let firstFailureAt = 0;
    let failureReported = false;

    const reportPersistentFailure = (error) => {
      const now = Date.now();
      if (!firstFailureAt || now - firstFailureAt > 2000) {
        firstFailureAt = now;
        consecutiveFailures = 0;
      }
      consecutiveFailures += 1;
      if (failureReported || consecutiveFailures < 30) return;
      failureReported = true;
      onFailure?.(new Error(
        `영상 프레임 변환이 반복적으로 실패했습니다. ${error?.message || error || ''}`.trim()
      ));
    };

    const ensureCanvas = () => {
      if (!canvas) {
        canvas = new OffscreenCanvas(output.width, output.height);
        context = canvas.getContext('2d', { alpha: false, desynchronized: true });
      }
      return context;
    };

    const transformer = new TransformStream({
      transform(frame, controller) {
        if (stopped) {
          frame.close();
          return;
        }

        try {
          const frameWidth = frame.displayWidth || frame.codedWidth;
          const frameHeight = frame.displayHeight || frame.codedHeight;
          const crop = getCrop(frameWidth, frameHeight);

          if (crop.width === output.width && crop.height === output.height) {
            // Zero-copy: no pixels are read back or re-drawn.
            controller.enqueue(new window.VideoFrame(frame, {
              visibleRect: crop,
              timestamp: frame.timestamp,
              duration: frame.duration ?? undefined
            }));
          } else {
            const ctx = ensureCanvas();
            const g = drawGeometry(crop, output, preserveScale);
            if (g.dw !== output.width || g.dh !== output.height) {
              ctx.fillStyle = '#000';
              ctx.fillRect(0, 0, output.width, output.height);
            }
            ctx.drawImage(frame, g.sx, g.sy, g.sw, g.sh, g.dx, g.dy, g.dw, g.dh);
            controller.enqueue(new window.VideoFrame(canvas, {
              timestamp: frame.timestamp,
              duration: frame.duration ?? undefined
            }));
          }
          consecutiveFailures = 0;
          firstFailureAt = 0;
        } catch (error) {
          reportPersistentFailure(error);
          if (failureReported) controller.error(error);
        } finally {
          frame.close();
        }
      }
    });

    processor.readable
      .pipeThrough(transformer)
      .pipeTo(generator.writable)
      .catch((error) => {
        if (!stopped && !failureReported) {
          failureReported = true;
          onFailure?.(new Error(`영상 처리 파이프라인이 종료되었습니다. ${error?.message || error || ''}`.trim()));
        }
      });

    return {
      track: generator,
      stop: () => {
        stopped = true;
        try {
          generator.stop();
        } catch {
          // already stopped
        }
      }
    };
  }

  /**
   * Fallback crop path for builds without insertable streams. Driven by
   * requestVideoFrameCallback with a timer backstop; `backgroundThrottling` is disabled on
   * the window so neither is throttled when the app is not visible.
   */
  async function createCanvasCroppedTrack(videoTrack, {
    getCrop,
    output,
    fps,
    preserveScale = false,
    onFailure = null
  }) {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([videoTrack]);
    await video.play().catch(() => {});

    const canvas = document.createElement('canvas');
    canvas.width = output.width;
    canvas.height = output.height;
    const context = canvas.getContext('2d', { alpha: false, desynchronized: true });
    const outputStream = canvas.captureStream(fps);

    let stopped = false;
    let frameHandle = 0;
    let timerHandle = 0;
    let consecutiveFailures = 0;
    let firstFailureAt = 0;
    let failureReported = false;

    const reportFailure = (error) => {
      const now = Date.now();
      if (!firstFailureAt || now - firstFailureAt > 2000) {
        firstFailureAt = now;
        consecutiveFailures = 0;
      }
      consecutiveFailures += 1;
      if (failureReported || consecutiveFailures < 30) return;
      failureReported = true;
      stopped = true;
      onFailure?.(new Error(
        `영상 프레임 변환이 반복적으로 실패했습니다. ${error?.message || error || ''}`.trim()
      ));
    };

    const draw = () => {
      if (stopped) return;
      if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
        try {
          const crop = getCrop(video.videoWidth, video.videoHeight);
          const g = drawGeometry(crop, output, preserveScale);
          if (g.dw !== output.width || g.dh !== output.height) {
            context.fillStyle = '#000';
            context.fillRect(0, 0, output.width, output.height);
          }
          context.drawImage(video, g.sx, g.sy, g.sw, g.sh, g.dx, g.dy, g.dw, g.dh);
          consecutiveFailures = 0;
          firstFailureAt = 0;
        } catch (error) {
          reportFailure(error);
        }
      }
      schedule();
    };

    // requestVideoFrameCallback stops firing while the video element is not rendered
    // (for example a hidden window). A slower timer keeps frames coming in that case;
    // whichever fires first draws and cancels the other.
    const backstopMs = Math.max(250, Math.round(3000 / fps));
    const schedule = () => {
      if (stopped) return;
      if (video.requestVideoFrameCallback) {
        const fire = () => {
          if (video.cancelVideoFrameCallback && frameHandle) video.cancelVideoFrameCallback(frameHandle);
          window.clearTimeout(timerHandle);
          frameHandle = 0;
          timerHandle = 0;
          draw();
        };
        frameHandle = video.requestVideoFrameCallback(fire);
        timerHandle = window.setTimeout(fire, backstopMs);
      } else {
        timerHandle = window.setTimeout(draw, Math.max(4, Math.round(1000 / fps)));
      }
    };
    schedule();

    return {
      track: outputStream.getVideoTracks()[0],
      stop: () => {
        stopped = true;
        if (video.cancelVideoFrameCallback && frameHandle) video.cancelVideoFrameCallback(frameHandle);
        window.clearTimeout(timerHandle);
        video.pause();
        video.srcObject = null;
        util.stopStream(outputStream);
      }
    };
  }

  function waitForTrackDimensions(track, timeoutMs = 5000) {
    const settings = track.getSettings?.() || {};
    if (settings.width && settings.height) return Promise.resolve(settings);

    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const poll = () => {
        const current = track.getSettings?.() || {};
        if (current.width && current.height) {
          resolve(current);
          return;
        }
        if (Date.now() > deadline) {
          reject(new Error('영상 정보를 읽는 시간이 초과되었습니다.'));
          return;
        }
        window.setTimeout(poll, 50);
      };
      poll();
    });
  }

  /**
   * Builds the stream handed to MediaRecorder (or to the preview element).
   *
   * @returns {Promise<object>} handle with `stream`, `cleanup`, `gains` and `output`
   */
  async function createCaptureStream({
    audio,
    cropArea,
    includeMic,
    source = state.selectedSource,
    mode = state.selectedMode,
    areaSelection = state.areaSelection,
    profile = RP4.profile.get(),
    onVideoProcessingFailure = null
  }) {
    if (!source) throw new Error('캡처 소스가 없습니다.');

    const desktop = await getDesktopStream(source, { audio, mode, profile });
    const inputs = [desktop.stream];
    const disposers = [];
    let audioContext = null;

    try {
      const videoTrack = desktop.stream.getVideoTracks()[0];
      if (!videoTrack) throw new Error('영상 트랙을 찾을 수 없습니다.');
      videoTrack.contentHint = 'motion';

      const wantsAreaCrop = Boolean(cropArea && mode === 'area');
      const wantsWindowCrop = source.type === 'window' && !wantsAreaCrop;

      const settings = await waitForTrackDimensions(videoTrack);
      const frameWidth = settings.width;
      const frameHeight = settings.height;

      let videoOut = { track: videoTrack, stop: null };
      let output = { width: util.makeEven(frameWidth), height: util.makeEven(frameHeight) };
      let cropPoller = null;

      // A lossless frame must match the even output size exactly. A full screen with an
      // odd width or height goes through the crop path with a whole-frame crop, which
      // drops the last column/row without resampling (zero-copy where supported).
      const oddLosslessFrame = Boolean(profile.lossless)
        && (output.width !== frameWidth || output.height !== frameHeight);

      if (wantsAreaCrop || wantsWindowCrop || oddLosslessFrame) {
        let getCrop;

        if (!wantsAreaCrop && !wantsWindowCrop) {
          getCrop = (width, height) => alignRect({ x: 0, y: 0, width, height }, width, height);
        } else if (wantsAreaCrop) {
          getCrop = (width, height) => areaCropFor(width, height, areaSelection);
        } else {
          const initialCrop = await window.rp4.getWindowClientCrop(source.id);
          if (!initialCrop) {
            RP4.ui.showToast('창 내부 영역을 찾지 못해 창 전체를 사용합니다.');
          }
          cropPoller = startWindowCropPoller(source.id, initialCrop);
          disposers.push(() => cropPoller.stop());
          getCrop = (width, height) => windowCropFor(cropPoller.crop, width, height);
        }

        const initialRect = getCrop(frameWidth, frameHeight);
        output = computeOutputSize(initialRect.width, initialRect.height, profile);
        videoOut = supportsZeroCopyCrop()
          ? createProcessedTrack(videoTrack, {
              getCrop,
              output,
              preserveScale: Boolean(profile.lossless),
              onFailure: onVideoProcessingFailure
            })
          : await createCanvasCroppedTrack(videoTrack, {
              getCrop,
              output,
              fps: profile.fps,
              preserveScale: Boolean(profile.lossless),
              onFailure: onVideoProcessingFailure
            });
        disposers.push(() => videoOut.stop?.());
      }

      const outputStream = new MediaStream([videoOut.track]);
      const gains = { system: null, mic: null };
      let hasMic = false;

      const audioSources = [];
      if (audio && desktop.stream.getAudioTracks().length > 0) {
        audioSources.push({
          key: 'system',
          stream: new MediaStream(desktop.stream.getAudioTracks()),
          gain: Number(els.systemVolume.value) / 100
        });
      }

      if (includeMic) {
        try {
          const micStream = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: false }
          });
          inputs.push(micStream);
          hasMic = micStream.getAudioTracks().length > 0;
          audioSources.push({
            key: 'mic',
            stream: micStream,
            gain: Number(els.micVolume.value) / 100
          });
        } catch {
          RP4.ui.showToast('마이크를 열 수 없어 마이크 없이 녹화합니다.');
        }
      }

      if (audioSources.length > 0) {
        audioContext = new AudioContext();
        if (audioContext.state === 'suspended') {
          await audioContext.resume();
        }
        if (audioContext.state !== 'running') {
          throw new Error('오디오 처리기를 시작할 수 없습니다. 창을 한 번 클릭한 뒤 다시 시도해 주세요.');
        }
        const destination = audioContext.createMediaStreamDestination();

        for (const entry of audioSources) {
          const node = audioContext.createMediaStreamSource(entry.stream);
          const gainNode = audioContext.createGain();
          gainNode.gain.value = entry.gain;
          node.connect(gainNode).connect(destination);
          // Retained so the sliders can adjust levels while recording. Previously the gain
          // was read once and dragging a slider mid-recording did nothing.
          gains[entry.key] = gainNode;
        }

        for (const track of destination.stream.getAudioTracks()) {
          outputStream.addTrack(track);
        }
      }

      return {
        stream: outputStream,
        output,
        requestedSystemAudio: Boolean(desktop.requestedSystemAudio),
        hasSystemAudio: Boolean(desktop.hasSystemAudio),
        requestedMic: Boolean(includeMic),
        hasMic,
        systemAudio: Boolean(desktop.hasSystemAudio),
        systemAudioUnavailable: Boolean(desktop.systemAudioUnavailable),
        gains,
        audioContext,
        cleanup: () => {
          for (const dispose of disposers.reverse()) {
            try {
              dispose();
            } catch {
              // best effort
            }
          }
          util.stopStream(outputStream);
          for (const stream of inputs) {
            util.stopStream(stream);
          }
          if (audioContext) {
            audioContext.close().catch(() => {});
          }
        }
      };
    } catch (error) {
      for (const dispose of disposers.reverse()) {
        try {
          dispose();
        } catch {
          // best effort
        }
      }
      for (const stream of inputs) {
        util.stopStream(stream);
      }
      await audioContext?.close().catch(() => {});
      throw error;
    }
  }

  function notifyAudioStatus(capture) {
    if (capture.requestedSystemAudio && !capture.hasSystemAudio) {
      RP4.ui.showToast(capture.hasMic
        ? '이 소스에서는 시스템 오디오를 사용할 수 없어 마이크만 녹음합니다.'
        : '이 소스에서는 시스템 오디오를 사용할 수 없어 오디오 없이 녹화합니다.');
    }
  }

  /**
   * Grabs a single full-resolution frame from a fresh capture.
   *
   * Screenshots used to be copied out of the preview <video>, which meant they were capped
   * at preview resolution and could be stale or black when the window was minimized -
   * precisely when the screenshot hotkey is most useful.
   */
  async function captureStill(snapshot = {}) {
    const source = snapshot.source || state.selectedSource;
    const mode = snapshot.mode || state.selectedMode;
    const areaSelection = snapshot.areaSelection || state.areaSelection;
    if (!source) throw new Error('캡처 소스가 없습니다.');
    const frame = await window.rp4.captureScreenshotSource({
      sourceId: source.id,
      mode,
      areaSelection,
      hasAreaSelection: snapshot.hasAreaSelection
    });
    const bitmap = await createImageBitmap(new Blob([frame.buffer], { type: 'image/png' }));
    try {
      if (bitmap.width * bitmap.height > MAX_RENDERER_SCREENSHOT_PIXELS) {
        throw new Error('WebP 스크린샷의 원본 영역이 안전한 처리 한도를 초과했습니다. 화질을 낮추지 않고 저장을 중단합니다.');
      }
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);

      return canvas;
    } finally {
      bitmap.close();
    }
  }

  RP4.capture = {
    pickRecorderMime,
    supportsZeroCopyCrop,
    createCaptureStream,
    notifyAudioStatus,
    captureStill,
    computeOutputSize
  };
}(window.RP4));
