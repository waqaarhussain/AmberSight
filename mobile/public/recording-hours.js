export const HOUR = 3600;

export function nvrSeconds(time) {
  if (!time) return NaN;
  const values = ['year','mon','day','hour','min','sec'].map(key => Number(time[key]));
  if (values.some(value => !Number.isInteger(value))) return NaN;
  const [year, month, day, hour, minute, second] = values;
  return Date.UTC(year, month - 1, day, hour, minute, second) / 1000;
}

export function clock(seconds) {
  return new Date(seconds * 1000).toISOString().slice(11, 19);
}

export function groupRecordingHours(files, day) {
  const startOfDay = Date.parse(day + 'T00:00:00Z') / 1000;
  const endOfDay = startOfDay + 24 * HOUR;
  const hours = new Map();
  for (const file of files) {
    const start = nvrSeconds(file.StartTime);
    const end = nvrSeconds(file.EndTime);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const firstHour = Math.max(startOfDay, Math.floor(start / HOUR) * HOUR);
    for (let hour = firstHour; hour < Math.min(end,endOfDay); hour += HOUR) {
      if (!hours.has(hour)) hours.set(hour, []);
      hours.get(hour).push({file,start,end,from:Math.max(start,hour),to:Math.min(end,hour+HOUR)});
    }
  }
  return [...hours.entries()].sort(([a],[b]) => a-b).map(([start,clips]) => ({
    start, clips:clips.sort((a,b) => a.from-b.from || b.to-a.to)
  }));
}

export function clipAt(hour,time) {
  return hour.clips.find(clip => time >= clip.from && time < clip.to);
}
