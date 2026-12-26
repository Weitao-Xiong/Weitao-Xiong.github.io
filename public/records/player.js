// Three original scores. Each melody note is [beat within the bar, MIDI pitch, length in beats].
// The chord rows contain the bass followed by the three notes of its voicing.
const scores = {
  snow: {
    bpm: 78, meter: 4, voice: 'bell',
    harmony: [[50,62,66,69],[47,62,66,71],[43,59,62,66],[45,61,64,69],
              [50,62,66,69],[54,61,66,69],[43,59,62,67],[45,61,64,67],
              [47,62,66,71],[43,59,62,66],[45,61,64,69],[50,62,66,69]],
    melody: [
      [[0,78,1.5],[1.5,81,.5],[2.5,76,1]], [[0,74,1],[1,78,1.5],[3,73,.75]],
      [[.5,71,.5],[1,74,1],[2,78,1.5]], [[0,76,1.5],[2,73,.5],[2.5,69,1]],
      [[0,74,2],[2,81,.5],[2.5,83,1]], [[0,85,1.5],[1.5,81,.5],[2,78,1.5]],
      [[0,79,1],[1.5,78,.5],[2,74,1.5]], [[0,73,2],[2.5,76,1]],
      [[0,78,.75],[1,74,.5],[1.5,71,1],[3,74,.5]], [[0,79,1],[1,78,.5],[1.5,74,1.5]],
      [[0,76,1.5],[2,73,1],[3,69,.75]], [[0,74,3]]
    ]
  },
  harbor: {
    bpm: 86, meter: 3, voice: 'guitar',
    harmony: [[48,60,64,67],[52,59,62,67],[53,57,60,64],[55,59,62,65],
              [45,57,60,64],[50,57,62,65],[55,59,62,67],[48,55,60,64],
              [53,57,60,65],[50,57,62,65],[55,59,62,65],[48,55,60,64]],
    melody: [
      [[0,67,.75],[1,72,1.5],[2.5,71,.5]], [[0,67,1],[1,64,1.75]],
      [[0,65,1],[1.5,69,.5],[2,72,1]], [[0,71,1.75],[2,67,.75]],
      [[0,69,.75],[1,76,1.5],[2.5,74,.5]], [[0,72,1],[1,69,1.5]],
      [[0,67,.75],[1,71,1],[2,74,.75]], [[0,72,2.5]],
      [[.5,72,.5],[1,69,.75],[2,65,.75]], [[0,64,.75],[1,65,1],[2,69,.75]],
      [[0,71,1],[1,69,.5],[1.5,67,1.25]], [[0,64,1],[1,60,1.5]]
    ]
  },
  vinyl: {
    bpm: 68, meter: 4, voice: 'keys',
    harmony: [[46,57,60,65],[43,53,58,62],[48,58,62,67],[41,55,57,63],
              [46,57,62,65],[50,57,60,65],[43,53,58,62],[41,55,57,63],
              [39,55,58,62],[48,58,62,67],[41,55,57,63],[46,57,60,65]],
    melody: [
      [[.5,65,1.25],[2,69,.5],[2.75,67,1]], [[0,62,2],[3.5,65,.5]],
      [[0,67,1.5],[2.5,70,.75]], [[.5,69,.5],[1.25,67,.75],[2.5,63,1]],
      [[0,65,1.75],[2.75,69,1]], [[.5,72,1],[2,69,.75],[3,65,.75]],
      [[0,67,1.75],[2.5,62,.75]], [[.75,63,.5],[1.5,65,1.75]],
      [[.5,67,1.25],[2.5,70,1]], [[0,74,1.5],[2,72,.5],[2.75,67,1]],
      [[.5,69,.75],[1.5,67,.75],[2.5,63,1]], [[0,62,2.5],[3.5,60,.4]]
    ]
  }
};

function arrange(id) {
  const score = scores[id];
  const notes = [];
  score.melody.forEach((bar, i) => {
    const start = i * score.meter;
    const [bass, low, middle, high] = score.harmony[i];
    const add = (beat, pitch, length, voice, gain = 1) => notes.push({beat:start + beat, pitch, length, voice, gain});
    bar.forEach(([beat, pitch, length]) => add(beat, pitch, length, score.voice));
    if (id === 'snow') {
      add(0, bass, 1.7, 'bass', .78);
      add(1, low, 1.1, 'pluck');
      add(2, high, 1.3, 'pluck');
      if (i % 2 === 0) add(3.5, middle, .5, 'pluck', .74);
    } else if (id === 'harbor') {
      add(0, bass, .95, 'bass');
      for (const beat of [1, 2]) {
        [low, middle, high].forEach((pitch, n) => add(beat + n * .028, pitch, .53, 'pluck', beat === 1 ? .8 : .64));
      }
    } else {
      add(0, bass, 1.3, 'bass');
      add(2.65, bass + (i % 2 === 0 ? 7 : 12), .8, 'bass', .77);
      for (const beat of [.65, 2.5]) {
        [low, middle, high].forEach((pitch, n) => add(beat + n * .012, pitch, .94, 'keys', .34));
      }
      add(0, 35, .28, 'kick');
      add(2, 35, .22, 'kick', .6);
      add(1, 76, .09, 'rim');
      add(3, 76, .09, 'rim', .78);
    }
  });
  return notes.sort((a,b) => a.beat - b.beat);
}

const voices = {
  bell:   {wave:'sine',     gain:.22, attack:.009, tail:.76, overtone:2.72, color:.19},
  guitar: {wave:'triangle', gain:.21, attack:.016, tail:.20, overtone:2,    color:.12},
  keys:   {wave:'sine',     gain:.24, attack:.024, tail:.30, overtone:2,    color:.28},
  bass:   {wave:'sine',     gain:.20, attack:.023, tail:.16, overtone:2,    color:.18},
  pluck:  {wave:'triangle', gain:.09, attack:.011, tail:.14},
  kick:   {wave:'sine',     gain:.12, attack:.009, tail:.06},
  rim:    {wave:'triangle', gain:.048,attack:.004, tail:.03}
};
const trackPicker = el('track');
const musicButton = el('music');
const trackStorageKey = 'journal.track';
let musicEnabled = false;
try {
  const saved = sessionStorage.getItem(trackStorageKey);
  if (Object.hasOwn(scores, saved)) trackPicker.value = saved;
} catch { /* The player also works with session storage disabled. */ }

let trackId = trackPicker.value;
let notes = arrange(trackId);
let audio = null;
let master = null;
let compressor = null;
let playing = false;
let generation = 0;
let timer = 0;
let origin = 0;
let resumeBeat = 0;
let scheduledBeat = 0;

function soundNote(voice, pitch, when, length, velocity = 1) {
  const v = voices[voice];
  const hz = 440 * 2 ** ((pitch - 69) / 12);
  function partial(wave, frequency, level, duration) {
    const osc = audio.createOscillator();
    const env = audio.createGain();
    const end = when + duration;
    osc.type = wave;
    osc.frequency.setValueAtTime(frequency, when);
    if (voice === 'kick') osc.frequency.exponentialRampToValueAtTime(43, when + .07);
    const gain = v.gain * velocity * level;
    env.gain.setValueAtTime(.0001, when);
    env.gain.exponentialRampToValueAtTime(gain, when + v.attack);
    env.gain.exponentialRampToValueAtTime(gain * .34, when + duration * .48);
    env.gain.exponentialRampToValueAtTime(.0001, end);
    osc.connect(env); env.connect(master);
    osc.start(when); osc.stop(end + .015);
    osc.onended = () => { osc.disconnect(); env.disconnect(); };
  }
  partial(v.wave, hz, 1, length + v.tail);
  if (v.overtone) partial('sine', hz * v.overtone, v.color, length * .5 + v.tail * .6);
}

function schedule() {
  if (!playing || !master) return;
  const score = scores[trackId];
  const beat = 60 / score.bpm;
  const cycle = score.meter * score.melody.length;
  const from = Math.max(scheduledBeat, (audio.currentTime - origin) / beat);
  const until = (audio.currentTime + .26 - origin) / beat;
  for (let loop = Math.floor(from / cycle); loop * cycle < until; loop++) {
    for (const n of notes) {
      const at = loop * cycle + n.beat;
      if (at < from || at >= until) continue;
      soundNote(n.voice, n.pitch, origin + at * beat, n.length * beat, n.gain);
    }
  }
  scheduledBeat = until;
  timer = setTimeout(schedule, 100);
}

function updateSoundUI() {
  const action = playing ? '暂停' : '播放';
  const trackTitle = '《' + trackPicker.selectedOptions[0].textContent + '》';
  for (const control of [musicButton, el('turntable')]) {
    control.setAttribute('aria-pressed', String(playing));
    control.setAttribute('aria-label', action + trackTitle);
  }
  el('music-label').textContent = action;
}

function pauseMusic() {
  generation++;
  playing = false;
  clearTimeout(timer);
  if (master) {
    const score = scores[trackId];
    resumeBeat = Math.max(0, (audio.currentTime - origin) * score.bpm / 60) % (score.meter * score.melody.length);
    const oldBus = master;
    master = null;
    oldBus.gain.setTargetAtTime(.0001, audio.currentTime, .009);
    setTimeout(() => oldBus.disconnect(), 65);
  }
  updateSoundUI();
}

async function startMusic(userAction = false) {
  if (!musicEnabled || document.hidden || playing) return;
  const token = ++generation;
  try {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!audio) {
      audio = new Audio();
      compressor = audio.createDynamicsCompressor();
      compressor.threshold.value = -4;
      compressor.knee.value = 0;
      compressor.ratio.value = 20;
      compressor.attack.value = 0;
      compressor.release.value = .28;
      compressor.connect(audio.destination);
      audio.onstatechange = () => {
        if (playing && audio.state !== 'running') pauseMusic();
      };
    }
    if (audio.state !== 'running') await audio.resume();
    if (token !== generation) return;
    if (audio.state !== 'running') return;
    master = audio.createGain();
    master.gain.value = 1.4;
    master.connect(compressor);
    const beat = 60 / scores[trackId].bpm;
    origin = audio.currentTime + .035 - resumeBeat * beat;
    scheduledBeat = resumeBeat;
    playing = true;
    updateSoundUI();
    schedule();
    el('sound-status').textContent = '';
  } catch {
    if (token !== generation) return;
    pauseMusic();
    musicEnabled = false;
    if (userAction) {
      el('music-label').textContent = '重试';
      el('sound-status').textContent = '暂时无法播放音乐。';
    }
  }
}

function toggleMusic() {
  musicEnabled = !musicEnabled;
  if (musicEnabled) startMusic(true);
  else pauseMusic();
}
musicButton.onclick = toggleMusic;
el('turntable').onclick = toggleMusic;
trackPicker.onchange = () => {
  pauseMusic();
  musicEnabled = true;
  trackId = trackPicker.value;
  notes = arrange(trackId);
  resumeBeat = 0;
  try { sessionStorage.setItem(trackStorageKey, trackId); } catch {}
  startMusic(true);
};

// Opening an external service hands playback to it until the next explicit tap.
document.addEventListener('click', event => {
  if (event.target.closest('a[target="_blank"]') && musicEnabled) {
    musicEnabled = false;
    pauseMusic();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) pauseMusic();
  else startMusic();
});
window.addEventListener('pagehide', pauseMusic);
window.addEventListener('pageshow', event => {
  if (event.persisted) startMusic();
});
updateSoundUI();
