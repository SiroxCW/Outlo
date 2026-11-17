// The sound of new mail: two soft notes rising a fifth, made here instead of shipped as a file.
// Each note is struck like a small bell: the tone, with two quieter overtones that fade sooner.
const NOTES = [
  { frequency: 880, at: 0, length: 0.9 },
  { frequency: 1318.5, at: 0.13, length: 1.1 },
];
const OVERTONES = [
  { ratio: 1, level: 1, fade: 1 },
  { ratio: 2, level: 0.16, fade: 0.4 },
  { ratio: 3, level: 0.05, fade: 0.25 },
];
const VOLUME = 0.28;
// The whole sound, in seconds.
export const CHIME_LENGTH = 1.3;

// Plays the chime into any audio graph, also one that only renders it, as the tests do.
export function scheduleChime(context: BaseAudioContext, start: number): void {
  const volume = context.createGain();
  volume.gain.value = VOLUME;
  volume.connect(context.destination);
  for (const note of NOTES) {
    const at = start + note.at;
    for (const overtone of OVERTONES) {
      const tone = context.createOscillator();
      tone.frequency.value = note.frequency * overtone.ratio;
      const level = context.createGain();
      const end = at + note.length * overtone.fade;
      level.gain.setValueAtTime(0, at);
      level.gain.linearRampToValueAtTime(overtone.level, at + 0.006);
      level.gain.exponentialRampToValueAtTime(0.0001, end);
      tone.connect(level).connect(volume);
      tone.start(at);
      tone.stop(end);
    }
  }
}

// An open audio line shows up in the sound settings of the desktop, so each chime gets its
// own and closes it afterwards.
export function playChime(): void {
  const context = new AudioContext();
  scheduleChime(context, context.currentTime + 0.02);
  setTimeout(() => void context.close(), (CHIME_LENGTH + 0.3) * 1000);
}
