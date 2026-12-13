const timeText = new Intl.DateTimeFormat(undefined, {hour:'2-digit', minute:'2-digit', second:'2-digit'});
const mediaURL = (route, values) => '/api/archive/' + route + '?' + new URLSearchParams(values);

export function createArchiveBrowser(section) {
  const element = id => section.querySelector('#archive-' + id);
  const video = element('video');
  const day = element('date');
  const camera = element('camera');
  const list = element('list');
  const searchStatus = element('results-status');
  const today = new Date();
  day.value = [today.getFullYear(), today.getMonth() + 1, today.getDate()]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2,'0')).join('-');
  let request;
  let recordings = [];
  let selected;
  let lastDay = '';

  async function load(route) {
    request?.abort();
    const current = new AbortController();
    request = current;
    try {
      const response = await fetch('/api/archive/' + route, {
        credentials:'same-origin',cache:'no-store',signal:current.signal
      });
      if (!response.ok) throw Error((await response.json().catch(() => ({}))).error || 'Could not reach the archive.');
      const result = await response.json();
      return request === current ? result : null;
    } catch (error) {
      if (current.signal.aborted || request !== current) return null;
      throw error;
    } finally {
      if (request === current) request = null;
    }
  }

  function closeVideo() {
    selected = undefined;
    element('player').hidden = true;
    element('clip').removeAttribute('href');
    element('player-status').textContent = '';
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  function updateClip() {
    if (!selected) return;
    const offset = Math.min(Math.ceil(selected.duration) - 1, Math.max(0, Math.floor(video.currentTime)));
    element('clip').href = mediaURL('clip',{id:selected.id,offset});
    element('clip-time').textContent = timeText.format(new Date(Date.parse(selected.start) + offset * 1000));
  }

  function openRecording(recording) {
    closeVideo();
    selected = recording;
    element('title').textContent = recording.cameraName + ' · ' + timeText.format(new Date(recording.start));
    element('player').hidden = false;
    video.src = mediaURL('media',{id:recording.id});
    updateClip();
    element('player').scrollIntoView({block:'nearest'});
    video.play().catch(() => {});
  }

  function render() {
    list.replaceChildren();
    const visible = recordings.filter(recording => !camera.value || recording.cameraId === camera.value);
    searchStatus.textContent = visible.length ? visible.length + ' recordings' : 'No archive recordings found.';
    for (const recording of visible) {
      const row = document.createElement('article');
      row.className = 'record';
      const description = document.createElement('div');
      const name = document.createElement('b');
      name.textContent = recording.cameraName;
      const time = document.createElement('p');
      const start = Date.parse(recording.start);
      time.textContent = timeText.format(new Date(start)) + ' – ' + timeText.format(new Date(start + recording.duration * 1000));
      const open = document.createElement('button');
      open.type = 'button';
      open.textContent = 'Open recording';
      open.onclick = () => openRecording(recording);
      description.append(name,time);
      row.append(description,open);
      list.append(row);
    }
  }

  async function search() {
    const date = day.value;
    closeVideo();
    list.replaceChildren();
    searchStatus.textContent = 'Looking up recordings…';
    try {
      const data = await load('catalog?' + new URLSearchParams({date}));
      if (!data) return;
      lastDay = date;
      recordings = data.recordings;
      const previous = camera.value;
      const pairings = new Map(recordings.map(recording => [recording.cameraId,recording.cameraName]));
      camera.replaceChildren(new Option('All cameras',''), ...Array.from(pairings, ([id,name]) => new Option(name,id)));
      if (pairings.has(previous)) camera.value = previous;
      render();
    } catch (error) {
      searchStatus.textContent = error.message;
    }
  }

  async function enter(force = false) {
    element('connection-status').textContent = 'Checking archive connection…';
    try {
      const status = await load('status');
      if (!status) return;
      element('provider').textContent = status.configured ? status.provider : 'Not connected';
      element('connection-status').textContent = status.configured
        ? 'Archive connector configured.' : 'No backup storage is connected.';
      element('setup').hidden = status.configured;
      element('browser').hidden = !status.configured;
      if (status.configured && (force || lastDay !== day.value)) await search();
    } catch (error) {
      element('provider').textContent = 'Unavailable';
      element('connection-status').textContent = error.message;
    }
  }

  element('refresh').onclick = () => void enter(true);
  element('search').onsubmit = event => {
    event.preventDefault();
    void search();
  };
  camera.onchange = render;
  element('close').onclick = closeVideo;
  video.ontimeupdate = video.onseeked = updateClip;
  video.onerror = () => {
    if (selected) element('player-status').textContent = 'This archive recording could not be opened.';
  };
  return {enter,leave(){request?.abort();request=undefined;closeVideo();}};
}
