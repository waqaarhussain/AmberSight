import {NvrError} from './nvr.js';

const STARTUP_TIMEOUT = 32000;
const STALL_TIMEOUT = 15000;
const AUTO_BALANCED_TIMEOUT = 10000;
const START_SPACING = 350;
const RECOVERY_DELAYS = [1000, 3000];
const REACHABLE_RETRY_DELAY = 10000;
const STABLE_PLAYBACK = 30000;
const LIVE_CHECK_INTERVAL = 2000;
const MAX_BUFFER_LAG = 4;
const CATCH_UP_TIMEOUT = 4000;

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

  function settleFeed(card) {
    if (!pendingFeeds?.delete(card) || pendingFeeds.size) return;
    pendingFeeds = null;
    container.classList.remove('awaiting-feeds');
    cameras.forEach(camera => camera.updateAudioControl());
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
    let probe;
    let run = 0;
    let hasVideo = false;
    let statistics = null;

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

    const profileKey = 'ambersight.auto-quality.' + client.base + '.' + cam.channel;
    function initialProfile() {
      if (quality.value !== 'auto') return quality.value;
      try {
        if (globalThis.localStorage.getItem(profileKey) === 'sub') return 'sub';
      } catch {}
      return 'ext';
    }

    async function start(profile = initialProfile(), recovery = 0, renewed = false) {
      stop();
      retry.textContent = 'Retry';
      retry.onclick = () => start();
      const attempt = run;
      let playingSince = null;
      const profileName = {main:'Clear', ext:'Balanced', sub:'Fluent'}[profile];
      const wait = quality.value === 'auto' && profile === 'ext' ? AUTO_BALANCED_TIMEOUT : STARTUP_TIMEOUT;
      const engine = globalThis.mpegts;
      const features = engine?.getFeatureList();
      show(recovery ? 'reconnecting' : 'connecting', (recovery ? 'Reconnecting ' : 'Opening ') + profileName + '…');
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
        if (quality.value === 'auto' && profile === 'ext' && statusCode !== 401 && statusCode !== 403) {
          void start('sub', recovery, renewed);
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
          enableStashBuffer: false,
          lazyLoad: false,
          autoCleanupSourceBuffer: true,
          autoCleanupMaxBackwardDuration: 30,
          autoCleanupMinBackwardDuration: 10,
          liveSync: true,
          liveSyncMaxLatency: 2.5,
          liveSyncTargetLatency: 1,
          liveSyncPlaybackRate: 1.1,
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
        let lastTime = 0;
        let lastFrames = null;
        let catchUpAt = null;
        function revealLivePicture() {
          updateBackdrop();
          feed.classList.add('has-video');
          show('playing', profileName + ' · ' + video.videoWidth + ' × ' + video.videoHeight);
        }
        video.onplaying = () => {
          lastProgress = Date.now();
          if (!hasVideo) {
            playingSince = lastProgress;
            if (quality.value === 'auto') {
              try { globalThis.localStorage.setItem(profileKey, profile); } catch {}
            }
          }
          clearTimeout(timeout);
          timeout = undefined;
          hasVideo = true;
          if (catchUpAt === null) revealLivePicture();
        };
        liveCheck = setInterval(() => {
          if (!hasVideo || attempt !== run) return;
          const now = Date.now();
          const time = video.currentTime;
          const frames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? null;
          const progressed = Math.abs(time - lastTime) > 0.05 ||
            (frames !== null && lastFrames !== null && frames > lastFrames);
          lastFrames = frames;
          lastTime = time;
          if (document.hidden) {
            lastProgress = now;
            if (catchUpAt !== null) catchUpAt = now;
            return;
          }
          const buffered = video.buffered;
          const range = (buffered?.length || 0) - 1;
          const end = range >= 0 ? buffered.end(range) : time;
          if (end - time > MAX_BUFFER_LAG) {
            if (catchUpAt === null) {
              catchUpAt = now;
              feed.classList.remove('has-video');
              show('buffering', 'Catching up to live…');
              if (!video.seeking) {
                const target = Math.max(buffered.start(range),end - 1);
                video.currentTime = target;
                lastTime = target;
              }
            } else if (now - catchUpAt >= CATCH_UP_TIMEOUT) {
              void fail('Video could not catch up to live.', true);
            }
            return;
          }
          if (catchUpAt !== null) {
            if (video.seeking || !progressed) {
              if (now - catchUpAt >= CATCH_UP_TIMEOUT) void fail('The live picture did not resume after skipping ahead.', true);
              return;
            }
            catchUpAt = null;
            revealLivePicture();
          }
          if (video.seeking || progressed) {
            if (!video.seeking) {
              if (card.dataset.state === 'buffering' && progressed) revealLivePicture();
              else updateBackdrop();
            }
            lastProgress = now;
            return;
          }
          if (now - lastProgress >= STALL_TIMEOUT) void fail('The live picture stopped advancing.', true);
        }, LIVE_CHECK_INTERVAL);
        video.onwaiting = () => {
          if (!hasVideo || document.hidden || video.seeking || video.readyState >= 3 ||
            catchUpAt !== null || card.dataset.state === 'buffering') return;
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
          (seconds===null?'':' · '+seconds.toFixed(1)+'s buffered ahead') +
          (Number.isFinite(statistics?.speed)?' · '+Math.round(statistics.speed)+' KB/s input':'') +
          (Number.isFinite(statistics?.dropped)?' · '+statistics.dropped+' dropped frames':'');
      },
      updateAudioControl() { audio.disabled = !hasVideo; },
      mute() { video.muted = true; audio.textContent = 'Unmute'; },
    };
    expand.onclick = () => fullscreen(camera);
    quality.onchange = () => start();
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
      pendingFeeds = cameras.length ? new Set(cameras.map(camera => camera.card)) : null;
      container.classList.toggle('awaiting-feeds', pendingFeeds !== null);
      cameras.forEach((camera, index) => {
        camera.mute();
        camera.startAfter(index * START_SPACING);
      });
    },
    bufferStatus() { return cameras.map(camera => camera.bufferStatus()); },
    pause() {
      pendingFeeds = null;
      container.classList.remove('awaiting-feeds');
      closeFullscreen();
      cameras.forEach(camera => camera.stop());
    },
  };
}
