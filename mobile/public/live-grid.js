import {NvrError} from './nvr.js';

const STARTUP_TIMEOUT = 32000;
const STALL_TIMEOUT = 15000;
const AUTO_CLEAR_TIMEOUT = 15000;
const AUTO_BALANCED_TIMEOUT = 10000;
const START_SPACING = 350;
const RECOVERY_DELAYS = [1000, 3000];
const REACHABLE_RETRY_DELAY = 10000;
const STABLE_PLAYBACK = 30000;
const LIVE_CHECK_INTERVAL = 2000;
const MAX_FEED_DRIFT = 20;
const BACKGROUND_GRACE = 10000;

function mediaMessage(type, detail, features) {
  if (type === 'MediaError') {
    if (/codec|format/i.test(detail) && !features.mseH265Playback) {
      return 'Browser could not decode this format. Try Fluent to check the video connection.';
    }
    return 'Video reached the player, but decoding failed.';
  }
  return 'The live video connection failed.';
}

async function describeRelayFailure(url, client, signal) {
  const response = await client.fetcher(url, {
    mode: 'same-origin', credentials: 'same-origin', redirect: 'manual',
    cache: 'no-store', headers: client.mediaHeaders(), signal,
  });
  const type = response.headers.get('Content-Type') || '';
  if (!response.ok && type.startsWith('application/json')) {
    const data = await response.json();
    if (data.kind === 'session') throw new NvrError('session', data.error);
    if (typeof data.error === 'string') return data.error;
  } else {
    await response.body?.cancel();
  }
  if (response.type === 'opaqueredirect' || response.status === 401 || response.status === 403) {
    return 'The private site session needs attention. Reopen AmberSight and sign in again.';
  }
  if (!response.ok) return 'The hosted video request failed (HTTP ' + response.status + ').';
  if (!type.startsWith('video/x-flv')) return 'The hosted site did not return an FLV video response.';
  return null;
}

export function createLiveGrid(container, report) {
  let cameras = [];
  let expanded;

  let pendingFeeds = null;
  let active = false;
  let hiddenAt = null;
  let suspended = false;
  let backgroundTimer;

  function settleFeed(card) {
    if (!pendingFeeds?.delete(card) || pendingFeeds.size) return;
    pendingFeeds = null;
    container.classList.remove('awaiting-feeds');
    cameras.forEach(camera => camera.updateAudioControl());
  }

  function clearFeedQueue() {
    pendingFeeds = null;
    container.classList.remove('awaiting-feeds');
  }

  function openFeeds(waitForAll) {
    suspended = false;
    pendingFeeds = waitForAll && cameras.length ? new Set(cameras.map(camera => camera.card)) : null;
    container.classList.toggle('awaiting-feeds', pendingFeeds !== null);
    cameras.forEach((camera, index) => camera.startAfter(index * START_SPACING));
  }

  function suspendFeeds() {
    clearTimeout(backgroundTimer);
    if (!active || suspended) return;
    suspended = true;
    clearFeedQueue();
    cameras.forEach(camera => camera.suspend());
  }

  function foreground() {
    if (!active || document.hidden) return;
    clearTimeout(backgroundTimer);
    // If the browser froze our timer, discard the old connections here instead.
    if (hiddenAt !== null && Date.now() - hiddenAt >= BACKGROUND_GRACE) suspendFeeds();
    hiddenAt = null;
    if (suspended) openFeeds(false);
    else cameras.forEach(camera => camera.checkFreshness());
  }

  function closeFullscreen() {
    if (!expanded) return;
    if (document.fullscreenElement === expanded.card) {
      document.exitFullscreen().catch(() => {});
    }
    expanded.card.classList.remove('camera-expanded');
    expanded.expand.textContent = 'Fullscreen';
    expanded = undefined;
    document.body.classList.remove('camera-fullscreen-open');
  }

  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && expanded && !expanded.card.classList.contains('camera-expanded')) {
      closeFullscreen();
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && expanded) closeFullscreen();
  });
  document.addEventListener('visibilitychange', () => {
    if (!active) return;
    if (document.hidden) {
      clearTimeout(backgroundTimer);
      hiddenAt = Date.now();
      backgroundTimer = setTimeout(suspendFeeds, BACKGROUND_GRACE);
    } else foreground();
  });
  globalThis.addEventListener('pagehide', suspendFeeds);
  globalThis.addEventListener('pageshow', foreground);

  function fullscreen(camera) {
    if (expanded === camera) {
      closeFullscreen();
      return;
    }
    expanded = camera;
    camera.expand.textContent = 'Exit fullscreen';
    if (camera.card.requestFullscreen && document.fullscreenEnabled) {
      camera.card.requestFullscreen().catch(() => useExpandedLayout(camera));
    } else {
      useExpandedLayout(camera);
    }
  }

  function useExpandedLayout(camera) {
    if (expanded !== camera) return;
    camera.card.classList.add('camera-expanded');
    document.body.classList.add('camera-fullscreen-open');
  }

  function setup(cam, client) {
    const card = document.createElement('article');
    card.className = 'camera';
    card.innerHTML = `
      <div class="camera-feed">
        <canvas class="camera-backdrop" width="24" height="16" aria-hidden="true"></canvas>
        <video playsinline muted disableRemotePlayback></video>
        <span class="feed-placeholder">Connecting…</span>
      </div>
      <div class="camera-info">
        <div class="camera-title"><h3></h3><button type="button" class="expand">Fullscreen</button></div>
        <div class="camera-actions">
          <select><option value="auto">Auto</option><option value="ext">Balanced</option><option value="sub">Fluent</option><option value="main">Clear</option></select>
          <button type="button" class="camera-audio">Unmute</button>
          <button type="button" class="camera-retry" hidden>Retry</button>
        </div>
        <p class="camera-status" role="status"></p>
      </div>`;
    const name = cam.name || 'Camera ' + (cam.channel + 1);
    const label = card.querySelector('h3');
    label.textContent = name;
    const video = card.querySelector('video');
    const feed = card.querySelector('.camera-feed');
    const backdrop = card.querySelector('.camera-backdrop');
    const backdropContext = backdrop.getContext('2d', {alpha:false});
    const placeholder = card.querySelector('.feed-placeholder');
    const quality = card.querySelector('select');
    const expand = card.querySelector('.expand');
    const retry = card.querySelector('.camera-retry');
    const audio = card.querySelector('.camera-audio');
    const status = card.querySelector('.camera-status');
    video.muted = true;
    quality.setAttribute('aria-label', name + ' stream quality');
    let player;
    let timeout;
    let liveCheck;
    let checkFreshness;
    let probe;
    let run = 0;
    let hasVideo = false;
    let statistics = null;
    let activeProfile;
    // Only reuse a profile proven to play on this browser during this page session.
    // Retry Clear on a reload or when the user explicitly selects Auto again.
    let preferredAutoProfile;

    function updateBackdrop() {
      if (!backdropContext || document.hidden || expanded?.card === card || video.readyState < 2) return;
      if (!video.videoWidth || !video.videoHeight || !feed.clientHeight) return;
      const tileRatio = feed.clientWidth / feed.clientHeight;
      const videoRatio = video.videoWidth / video.videoHeight;
      backdrop.hidden = Math.abs(tileRatio - videoRatio) < 0.03;
      if (!backdrop.hidden) backdropContext.drawImage(video, 0, 0, backdrop.width, backdrop.height);
    }

    function show(state, message) {
      card.dataset.state = state;
      placeholder.textContent = state === 'error' ? 'Video unavailable' :
        state === 'playing' && pendingFeeds ? 'Ready. Waiting for other cameras…' : message;
      status.textContent = message;
      retry.hidden = state !== 'error';
      if (state === 'playing' || state === 'error') settleFeed(card);
      audio.disabled = !hasVideo || pendingFeeds !== null;
      report(cameras, cam, state, message);
    }

    function stop() {
      run++;
      clearTimeout(timeout);
      clearInterval(liveCheck);
      timeout = liveCheck = undefined;
      checkFreshness = undefined;
      probe?.abort();
      probe = undefined;
      video.onplaying = video.onwaiting = video.onerror = null;
      hasVideo = false;
      statistics = null;
      feed.classList.remove('has-video');
      if (player) {
        const closing = player;
        player = undefined;
        closing.destroy();
      }
    }

    function initialProfile() {
      return quality.value === 'auto' ? (preferredAutoProfile || 'main') : quality.value;
    }

    async function start(profile = initialProfile(), recovery = 0, renewed = false, reason = '') {
      stop();
      retry.textContent = 'Retry';
      retry.onclick = () => start();
      const attempt = run;
      let playingSince = null;
      const profileName = {main:'Clear', ext:'Balanced', sub:'Fluent'}[profile];
      activeProfile = profile;
      const wait = quality.value !== 'auto' ? STARTUP_TIMEOUT :
        profile === 'main' ? AUTO_CLEAR_TIMEOUT :
        profile === 'ext' ? AUTO_BALANCED_TIMEOUT : STARTUP_TIMEOUT;
      const engine = globalThis.mpegts;
      const features = engine?.getFeatureList();
      const message = (recovery ? 'Reconnecting ' : 'Opening ') + profileName + '…';
      show(recovery ? 'reconnecting' : 'connecting', reason ? reason + ' ' + message : message);
      if (!features?.mseLivePlayback) {
        show('error', 'This browser cannot play live HTTP-FLV in AmberSight.');
        return;
      }
      try {
        if (client.isRelay) await client.ensureSession();
      } catch (error) {
        if (attempt === run) show('error', error.message || 'Could not renew the NVR session.');
        return;
      }
      if (attempt !== run) return;
      const sessionToken = client.token;
      async function recoverSession(failedRun) {
        settleFeed(card);
        show('reconnecting', 'Renewing the NVR session…');
        try {
          await client.ensureSession(sessionToken);
          if (failedRun === run) void start(profile, recovery, true);
        } catch (error) {
          if (failedRun === run) show('error', error.message || 'Could not renew the NVR session.');
        }
      }
      let url;
      const fail = async (message, inspectRelay = false, statusCode) => {
        if (attempt !== run) return;
        if (client.isRelay && !renewed && statusCode === 401) {
          stop();
          await recoverSession(run);
          return;
        }
        // Try original video in quality order. An unsupported HEVC decoder does
        // not rule out Clear for cameras that supply H.264. Never silently
        // downgrade a manually selected stream, or disguise a sign-in failure.
        const nextProfile = profile === 'main' ? 'ext' : profile === 'ext' ? 'sub' : null;
        if (quality.value === 'auto' && nextProfile && statusCode !== 401 && statusCode !== 403 &&
            (!hasVideo || !inspectRelay)) {
          if (preferredAutoProfile === profile) preferredAutoProfile = undefined;
          void start(nextProfile, 0, renewed, profileName + ' unavailable.');
          return;
        }
        const retryNumber = playingSince !== null && Date.now() - playingSince >= STABLE_PLAYBACK ? 0 : recovery;
        stop();
        const failedRun = run;
        if (inspectRelay && statusCode !== 401 && statusCode !== 403 && retryNumber < RECOVERY_DELAYS.length) {
          settleFeed(card);
          show('reconnecting', message + ' Reconnecting ' + profileName + '…');
          timeout = setTimeout(() => {
            if (failedRun === run) void start(profile, retryNumber + 1, renewed);
          }, RECOVERY_DELAYS[retryNumber]);
          return;
        }
        show('error', profileName + ' · ' + message);
        if (!inspectRelay || !client.isRelay || !url) return;
        probe = new AbortController();
        const controller = probe;
        const deadline = setTimeout(() => controller.abort(), STARTUP_TIMEOUT);
        try {
          const details = await describeRelayFailure(url, client, controller.signal);
          if (run !== failedRun) return;
          if (details !== null) {
            show('error', profileName + ' · ' + details);
            return;
          }
          show('reconnecting', profileName + ' · Feed reachable. Reconnecting…');
          // Use a fresh player. The diagnostic response is cancelled and never played.
          const delay = retryNumber === RECOVERY_DELAYS.length ? RECOVERY_DELAYS[0] : REACHABLE_RETRY_DELAY;
          timeout = setTimeout(() => {
            if (run === failedRun) void start(profile, RECOVERY_DELAYS.length + 1, renewed);
          }, delay);
        } catch (error) {
          if (run !== failedRun) return;
          if (error.kind === 'session' && !renewed) await recoverSession(failedRun);
          else show('error', error.kind === 'session' ? 'The NVR rejected its renewed session. Try Reconnect from Connection.' :
            profileName + ' · The browser could not read the hosted live video response.');
        } finally {
          clearTimeout(deadline);
          if (probe === controller) probe = undefined;
        }
      };
      try {
        url = new URL(client.flvURL(cam.channel, profile), location.href).href;
        engine.LoggingControl.enableAll = false;
        engine.LoggingControl.enableCallback = false;
        player = engine.createPlayer({
          type: 'flv', isLive: true, url, hasAudio: true, hasVideo: true,
          cors: !client.isRelay, withCredentials: !!client.isRelay,
          referrerPolicy: client.isRelay ? 'same-origin' : 'no-referrer',
        }, {
          enableWorker: true,
          enableStashBuffer: true,
          lazyLoad: false,
          autoCleanupSourceBuffer: true,
          autoCleanupMaxBackwardDuration: 30,
          autoCleanupMinBackwardDuration: 10,
          liveBufferLatencyChasing: true,
          liveBufferLatencyMaxLatency: 3,
          liveBufferLatencyMinRemain: 0.5,
          liveSync: true,
          headers: client.mediaHeaders?.() || {},
        });
        player.on(engine.Events.ERROR, (type, detail, info) => {
          void fail(mediaMessage(type, detail, features), type === 'NetworkError', info?.code);
        });
        if (engine.Events.STATISTICS_INFO) {
          player.on(engine.Events.STATISTICS_INFO, info => {
            if (attempt === run) statistics = {speed:info.speed, dropped:info.droppedFrames};
          });
        }
        if (engine.Events.LOADING_COMPLETE) {
          player.on(engine.Events.LOADING_COMPLETE, () => {
            // A completed download can still have frames available for playback.
            if (!hasVideo) void fail('The live feed ended before playback started.', true);
          });
        }
        let lastProgress = Date.now();
        let lastCheck = lastProgress;
        let lastTime = 0;
        let lastFrames = null;
        let bestFeedOffset;
        checkFreshness = (now = Date.now()) => {
          if (!hasVideo || document.hidden || attempt !== run) return false;
          const buffered = video.buffered;
          const edge = buffered.length ? buffered.end(buffered.length - 1) : video.currentTime;
          const offset = now / 1000 - edge;
          bestFeedOffset = Math.min(bestFeedOffset ?? offset, offset);
          const drift = offset - bestFeedOffset;
          if (drift < MAX_FEED_DRIFT) return false;

          // Seeking inside this buffer cannot recover time missing at its newest edge.
          settleFeed(card);
          void start(profile, 1, renewed, 'Feed fell ' + Math.round(drift) + 's behind.');
          return true;
        };
        function revealLivePicture() {
          updateBackdrop();
          feed.classList.add('has-video');
          show('playing', profileName + ' · ' + video.videoWidth + ' × ' + video.videoHeight);
        }
        video.onplaying = () => {
          lastProgress = Date.now();
          if (!hasVideo) {
            playingSince = lastProgress;
            if (quality.value === 'auto') preferredAutoProfile = profile;
          }
          clearTimeout(timeout);
          timeout = undefined;
          hasVideo = true;
          if (!checkFreshness(lastProgress)) revealLivePicture();
        };
        liveCheck = setInterval(() => {
          if (!hasVideo || attempt !== run) return;
          const now = Date.now();
          const time = video.currentTime;
          const frames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? null;
          const progressed = !video.seeking && (Math.abs(time - lastTime) > 0.05 ||
            (frames !== null && lastFrames !== null && frames > lastFrames));
          lastFrames = frames;
          lastTime = time;
          // A suspended tab can miss several checks without losing its stream.
          if (document.hidden || now - lastCheck >= STALL_TIMEOUT) lastProgress = now;
          lastCheck = now;
          if (document.hidden || checkFreshness(now)) return;
          if (progressed) {
            lastProgress = now;
            if (card.dataset.state === 'buffering') revealLivePicture();
            else updateBackdrop();
          } else if (now - lastProgress >= STALL_TIMEOUT) {
            void fail('The live picture stopped advancing.', true);
          }
        }, LIVE_CHECK_INTERVAL);
        video.onwaiting = () => {
          if (!hasVideo || document.hidden || video.seeking || video.readyState >= 3 ||
            card.dataset.state === 'buffering') return;
          show('buffering', 'Buffering ' + profileName + '…');
        };
        video.onerror = () => {
          if (video.error?.code === 3) void fail('The browser received video but could not decode it.');
        };
        player.attachMediaElement(video);
        timeout = setTimeout(() => void fail('No decoded video arrived.', true), wait);
        player.load();
        player.play()?.catch(error => {
          if (attempt !== run || error.name !== 'NotAllowedError') return;
          clearTimeout(timeout);
          timeout = undefined;
          retry.hidden = false;
          retry.textContent = 'Play';
          placeholder.textContent = status.textContent = 'Tap Play to start this camera.';
          settleFeed(card);
          retry.onclick = () => {
            retry.hidden = true;
            retry.textContent = 'Retry';
            retry.onclick = () => start();
            timeout = setTimeout(() => void fail('No decoded video arrived.', true), wait);
            video.play().catch(() => void fail('Playback could not start.'));
          };
        });
      } catch {
        void fail('Could not initialise this camera player.');
      }
    }

    const camera = {
      card, expand, video, stop,
      checkFreshness() { checkFreshness?.(); },
      suspend() {
        stop();
        show('waiting', 'Live view paused in the background.');
      },
      startAfter(delay) {
        if (delay === 0) {
          void start();
          return;
        }
        stop();
        show('connecting', 'Opening camera…');
        timeout = setTimeout(() => void start(), delay);
      },
      bufferStatus() {
        const ranges = video.buffered;
        const seconds = ranges?.length ? Math.max(0, ranges.end(ranges.length - 1) - video.currentTime) : null;
        return 'Channel ' + (cam.channel + 1) + ' · ' + (card.dataset.state || 'waiting') +
          (activeProfile?' · '+({main:'Clear',ext:'Balanced',sub:'Fluent'}[activeProfile]):'') +
          (hasVideo && video.videoWidth && video.videoHeight ? ' · '+video.videoWidth+' × '+video.videoHeight : '') +
          (seconds===null?'':' · '+seconds.toFixed(1)+'s buffered ahead') +
          (Number.isFinite(statistics?.speed)?' · '+Math.round(statistics.speed)+' KB/s input':'') +
          (Number.isFinite(statistics?.dropped)?' · '+statistics.dropped+' dropped frames':'');
      },
      updateAudioControl() { audio.disabled = !hasVideo; },
      mute() { video.muted = true; audio.textContent = 'Unmute'; },
    };
    expand.onclick = () => fullscreen(camera);
    quality.onchange = () => {
      if (quality.value === 'auto') preferredAutoProfile = undefined;
      void start();
    };
    audio.onclick = () => {
      const muted = !video.muted;
      if (!muted) {
        for (const other of cameras) {
          other.video.muted = true;
          other.card.querySelector('.camera-audio').textContent = 'Unmute';
        }
      }
      video.muted = muted;
      audio.textContent = muted ? 'Unmute' : 'Mute';
    };
    container.append(card);
    return camera;
  }

  return {
    setChannels(channels, client) {
      this.pause();
      container.replaceChildren();
      cameras = channels.map(cam => setup(cam, client));
    },
    resume() {
      active = true;
      cameras.forEach(camera => camera.mute());
      if (document.hidden) suspendFeeds();
      else openFeeds(true);
    },
    bufferStatus() { return cameras.map(camera => camera.bufferStatus()); },
    pause() {
      active = false;
      hiddenAt = null;
      suspended = false;
      clearTimeout(backgroundTimer);
      clearFeedQueue();
      closeFullscreen();
      cameras.forEach(camera => camera.stop());
    },
  };
}
