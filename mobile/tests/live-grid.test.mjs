import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLiveGrid} from '../public/live-grid.js';

function element() {
  const children = new Map();
  const classes = new Set();
  return {
    dataset: {}, value: 'sub',
    classList: {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name),
    },
    append() {}, replaceChildren() {}, setAttribute() {},
    getContext: () => null,
    querySelector(name) {
      if (!children.has(name)) children.set(name, element());
      return children.get(name);
    },
  };
}

test('live view opens fresh connections after background suspension', t => {
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval']});
  const events = new Map();
  const register = (name, listener) => events.set(name, listener);
  globalThis.addEventListener = register;
  globalThis.document = {hidden:false, createElement:element, addEventListener:register};
  globalThis.location = {href:'https://example.test'};
  const players = [];
  globalThis.mpegts = {
    getFeatureList: () => ({mseLivePlayback:true}),
    LoggingControl: {}, Events:{ERROR:'error'},
    createPlayer() {
      const player = {on(){}, attachMediaElement(){}, load(){}, play(){}, destroy(){this.closed = true;}};
      players.push(player);
      return player;
    },
  };
  const grid = createLiveGrid(element(), () => {});
  const client = {base:'https://example.test', flvURL: channel => '/flv/' + channel};
  grid.setChannels([{channel:0},{channel:1}], client);
  grid.resume();
  t.mock.timers.tick(350);
  assert.equal(players.length, 2);

  const visibility = hidden => {
    document.hidden = hidden;
    events.get('visibilitychange')();
  };
  visibility(true);
  t.mock.timers.tick(2000);
  visibility(false);
  assert.equal(players.length, 2);
  assert.equal(players.some(player => player.closed), false);

  visibility(true);
  t.mock.timers.tick(10000);
  assert.ok(players.every(player => player.closed));
  visibility(false);
  t.mock.timers.tick(350);
  assert.equal(players.length, 4);

  visibility(true);
  t.mock.timers.setTime(Date.now() + 3600000);
  visibility(false);
  assert.ok(players.slice(0,4).every(player => player.closed));
  t.mock.timers.tick(350);
  assert.equal(players.length, 6);

  events.get('pagehide')();
  assert.ok(players.every(player => player.closed));
  events.get('pageshow')();
  t.mock.timers.tick(350);
  assert.equal(players.length, 8);

  visibility(true);
  grid.pause();
  visibility(false);
  t.mock.timers.tick(10000);
  assert.equal(players.length, 8);
});

function qualityHarness(t, selection = 'auto') {
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval']});
  const events = new Map();
  const register = (name, listener) => events.set(name, listener);
  const container = element();
  const cards = [];
  const players = [];
  const messages = [];
  container.append = card => cards.push(card);
  globalThis.addEventListener = register;
  globalThis.document = {
    hidden:false, addEventListener:register,
    createElement() {
      const card = element();
      card.querySelector('select').value = selection;
      const video = card.querySelector('video');
      Object.assign(video, {buffered:{length:0}, currentTime:0, videoWidth:2560, videoHeight:1440});
      return card;
    },
  };
  globalThis.location = {href:'https://example.test'};
  globalThis.mpegts = {
    getFeatureList: () => ({mseLivePlayback:true,mseH265Playback:false}),
    LoggingControl:{}, Events:{ERROR:'error'},
    createPlayer(source) {
      const callbacks = new Map();
      const player = {
        source, on(event,fn){callbacks.set(event,fn);},
        attachMediaElement(video){this.video=video;},
        load(){}, play(){}, destroy(){this.closed=true;},
        fail(type='MediaError', status){callbacks.get('error')(type,'decode',{code:status});},
      };
      players.push(player);
      return player;
    },
  };
  const client = {base:'https://example.test',flvURL:(channel,profile)=>'/flv/'+channel+'/'+profile};
  const grid = createLiveGrid(container, (_cameras, _cam, _state, message)=>messages.push(message));
  grid.setChannels([{channel:0}],client);
  grid.resume();
  return {grid, players, cards, messages,
    profiles:()=>players.map(player=>player.source.url.split('/').at(-1))};
}

test('Auto tries Clear even without HEVC support, because it may be H.264', t => {
  const h = qualityHarness(t);
  assert.deepEqual(h.profiles(), ['main']);
  h.players[0].video.onplaying();
  assert.match(h.messages.at(-1), /Clear · 2560 × 1440/);
  assert.match(h.grid.bufferStatus()[0], /playing · Clear · 2560 × 1440/);
  h.grid.pause();
});

test('Auto falls back Clear to Balanced to Fluent and remembers the working profile', t => {
  const h = qualityHarness(t);
  h.players[0].fail();
  assert.deepEqual(h.profiles(), ['main','ext']);
  assert.ok(h.players[0].closed);
  h.players[1].fail();
  assert.deepEqual(h.profiles(), ['main','ext','sub']);
  assert.ok(h.players[1].closed);
  h.players[2].video.onplaying();
  h.grid.pause();
  h.grid.resume();
  assert.deepEqual(h.profiles(), ['main','ext','sub','sub']);
  h.cards[0].querySelector('select').onchange();
  assert.deepEqual(h.profiles(), ['main','ext','sub','sub','main']);
  h.grid.pause();
});

test('Auto uses a functioning Balanced stream after a Clear startup timeout', t => {
  const h = qualityHarness(t);
  t.mock.timers.tick(15000);
  assert.deepEqual(h.profiles(), ['main','ext']);
  h.players[1].video.onplaying();
  assert.match(h.messages.at(-1), /Balanced · 2560 × 1440/);
  h.grid.pause();
});

test('Manual Clear and authentication failures must not silently downgrade', t => {
  const h = qualityHarness(t,'main');
  h.players[0].fail();
  assert.deepEqual(h.profiles(), ['main']);
  assert.match(h.messages.at(-1), /Clear · Video reached/);
  h.cards[0].querySelector('select').value='auto';
  h.cards[0].querySelector('select').onchange();
  h.players[1].fail('NetworkError',403);
  assert.deepEqual(h.profiles(), ['main','main']);
  h.grid.pause();
});
