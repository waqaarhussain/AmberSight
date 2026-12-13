import {test} from 'node:test';
import assert from 'node:assert/strict';
import {HOUR, clock, clipAt, groupRecordingHours} from '../public/recording-hours.js';

const time=(day,hour,min)=>({year:2026,mon:12,day,hour,min,sec:0});

test('groups recording parts by NVR clock hour and preserves gaps',()=>{
 const before={StartTime:time(12,23,58),EndTime:time(13,0,15)};
 const next={StartTime:time(13,0,22),EndTime:time(13,1,5)};
 const hours=groupRecordingHours([next,before],'2026-12-13');
 assert.deepEqual(hours.map(hour=>clock(hour.start)),['00:00:00','01:00:00']);
 assert.equal(clipAt(hours[0],hours[0].start+10).file,before);
 assert.equal(clipAt(hours[0],hours[0].start+20*60),undefined);
 assert.equal(clipAt(hours[1],hours[0].start+HOUR+4*60).file,next);
 assert.equal(clipAt(hours[1],hours[1].start+5*60),undefined);
});
