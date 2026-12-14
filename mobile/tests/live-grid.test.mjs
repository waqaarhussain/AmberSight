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
