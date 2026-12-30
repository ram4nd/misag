//! The finish sounds, played by the backend on macOS, where WebKit's Web Audio can
//! go silent after some time, while still saying it runs. Elsewhere src/sounds.ts plays
//! them with Web Audio. Both read the tones from src/finishSounds.json. Off macOS
//! this module is built only for its tests.

use crate::settings::FinishSound;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, ExitStatus};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Samples per second of the made sound.
const RATE: u32 = 44_100;

/// The tones of every sound, shared with src/sounds.ts.
const SOUNDS_JSON: &str = include_str!("../../src/finishSounds.json");

/// The shape of a tone's wave.
#[derive(Deserialize, Debug, Clone, Copy, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Wave {
    #[default]
    Sine,
    Triangle,
}

/// A tone: frequency (Hz), start and length (s, longer than `attack`), loudness (0 to 1).
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
struct Tone {
    freq: f64,
    at: f64,
    length: f64,
    gain: f64,
    #[serde(default)]
    wave: Wave,
}

/// src/finishSounds.json: the loudness each tone starts and ends at, how long it
/// takes to reach its own (s), and each sound's tones.
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
struct Sounds {
    quiet: f64,
    attack: f64,
    sounds: HashMap<String, Vec<Tone>>,
}

fn sounds() -> &'static Sounds {
    static SOUNDS: OnceLock<Sounds> = OnceLock::new();
    SOUNDS.get_or_init(|| serde_json::from_str(SOUNDS_JSON).expect("src/finishSounds.json is checked by the tests"))
}

/// The sound's tones, or none for Off.
fn tones(sound: FinishSound) -> &'static [Tone] {
    sounds().sounds.get(sound.as_str()).map_or(&[], Vec::as_slice)
}

/// How long the sound rings (s).
fn length(sound: FinishSound) -> f64 {
    tones(sound).iter().map(|t| t.at + t.length).fold(0.0, f64::max)
}

/// The tone's loudness `t` seconds after it starts: exponential ramps up over
/// `attack` and down to `quiet` at its end, like Web Audio's `exponentialRampToValueAtTime`.
fn envelope(s: &Sounds, tone: &Tone, t: f64) -> f64 {
    if t < 0.0 || t >= tone.length {
        0.0
    } else if t < s.attack {
        s.quiet * (tone.gain / s.quiet).powf(t / s.attack)
    } else {
        tone.gain * (s.quiet / tone.gain).powf((t - s.attack) / (tone.length - s.attack))
    }
}

/// The wave of a tone at phase `p` (in cycles), from -1 to 1.
fn wave(tone: &Tone, p: f64) -> f64 {
    match tone.wave {
        Wave::Triangle => 1.0 - 4.0 * (p.fract() - 0.5).abs(),
        Wave::Sine => (p * std::f64::consts::TAU).sin(),
    }
}

/// The sound as a 16-bit mono WAV file, or None for Off.
pub fn wav(sound: FinishSound) -> Option<Vec<u8>> {
    let tones = tones(sound);
    if tones.is_empty() {
        return None;
    }
    let s = sounds();
    let count = (length(sound) * RATE as f64).ceil() as u32;
    let data_len = count * 2;
    let mut out = Vec::with_capacity(44 + data_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&RATE.to_le_bytes());
    out.extend_from_slice(&(RATE * 2).to_le_bytes()); // bytes per second
    out.extend_from_slice(&2u16.to_le_bytes()); // bytes per sample
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for i in 0..count {
        let t = i as f64 / RATE as f64;
        let v: f64 = tones
            .iter()
            .map(|tone| {
                let local = t - tone.at;
                envelope(s, tone, local) * wave(tone, local * tone.freq)
            })
            .sum();
        let sample = (v.clamp(-1.0, 1.0) * i16::MAX as f64).round() as i16;
        out.extend_from_slice(&sample.to_le_bytes());
    }
    Some(out)
}

/// The sound's WAV file in `dir`, `<sound>.wav`: written when missing or different,
/// to a temporary name first and then renamed into place, so an `afplay` reading it
/// never sees it half written. Sounds played at once wait on each other here.
pub fn ensure_wav(dir: &Path, sound: FinishSound) -> Result<PathBuf, String> {
    static WRITING: Mutex<()> = Mutex::new(());
    let bytes = wav(sound).ok_or_else(|| format!("the {} sound has no tones to play", sound.as_str()))?;
    let path = dir.join(format!("{}.wav", sound.as_str()));
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    match std::fs::read(&path) {
        Ok(current) if current == bytes => return Ok(path),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("could not read {}: {e}", path.display())),
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("could not make {}: {e}", dir.display()))?;
    let temp = dir.join(format!(".{}.{}.tmp", sound.as_str(), std::process::id()));
    std::fs::write(&temp, &bytes).map_err(|e| format!("could not write {}: {e}", temp.display()))?;
    std::fs::rename(&temp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&temp);
        format!("could not put the sound in place at {}: {e}", path.display())
    })?;
    Ok(path)
}

/// Waits for `child` to exit, killing it if it has not within `timeout`.
pub fn wait_for(child: &mut Child, timeout: Duration) -> Result<ExitStatus, String> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait().map_err(|e| format!("could not wait for it: {e}"))? {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("it did not finish within {} s, so it was stopped", timeout.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Plays the sound with `afplay`, which opens the output that is the default now,
/// from its WAV file in `dir` (see `ensure_wav`), and returns once it has played.
/// An `afplay` still running a few seconds after the sound should have ended is stopped.
#[cfg(target_os = "macos")]
pub fn play(dir: &Path, sound: FinishSound) -> Result<(), String> {
    let path = ensure_wav(dir, sound)?;
    let mut afplay = std::process::Command::new("/usr/bin/afplay");
    run(afplay.arg(&path), sound.as_str(), Duration::from_secs_f64(length(sound) + 5.0))
}

/// Runs the player `command` to its end for the sound `name`; an error says why it did not play.
#[cfg(any(target_os = "macos", all(test, unix)))]
fn run(command: &mut std::process::Command, name: &str, timeout: Duration) -> Result<(), String> {
    use std::io::Read;
    use std::process::Stdio;
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("could not run afplay for the {name} sound: {e}"))?;
    let status = wait_for(&mut child, timeout).map_err(|e| format!("afplay could not play the {name} sound: {e}"))?;
    if status.success() {
        return Ok(());
    }
    let mut stderr = String::new();
    if let Some(mut pipe) = child.stderr.take() {
        let _ = pipe.read_to_string(&mut stderr);
    }
    let stderr = stderr.trim();
    let detail = if stderr.is_empty() { String::new() } else { format!(": {stderr}") };
    Err(format!("afplay could not play the {name} sound ({status}){detail}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::temp_dir;

    const PLAYED: [FinishSound; 3] = [FinishSound::Chime, FinishSound::Bell, FinishSound::Pop];

    fn u16_at(b: &[u8], at: usize) -> u16 {
        u16::from_le_bytes([b[at], b[at + 1]])
    }

    fn u32_at(b: &[u8], at: usize) -> u32 {
        u32::from_le_bytes(b[at..at + 4].try_into().unwrap())
    }

    fn samples(bytes: &[u8]) -> Vec<i16> {
        bytes[44..].as_chunks::<2>().0.iter().map(|c| i16::from_le_bytes(*c)).collect()
    }

    #[test]
    fn the_shared_file_has_tones_for_exactly_the_sounds_that_play() {
        let s = sounds();
        let mut names: Vec<&str> = s.sounds.keys().map(String::as_str).collect();
        names.sort();
        assert_eq!(names, ["bell", "chime", "pop"]);
        for sound in PLAYED {
            assert!(!tones(sound).is_empty(), "{sound:?}");
            for t in tones(sound) {
                assert!(t.freq > 0.0 && t.at >= 0.0 && t.length > s.attack && t.gain > s.quiet, "{sound:?} {t:?}");
            }
        }
        assert_eq!(tones(FinishSound::Pop)[0].wave, Wave::Triangle);
        assert_eq!(tones(FinishSound::Bell)[0].wave, Wave::Sine);
    }

    #[cfg(unix)]
    #[test]
    fn a_player_that_fails_says_why() {
        let sh = |script: &str| {
            run(std::process::Command::new("/bin/sh").args(["-c", script]), "bell", Duration::from_secs(5))
        };
        assert_eq!(sh("exit 0"), Ok(()));
        let err = sh("echo no output device >&2; exit 3").unwrap_err();
        assert!(err.contains("bell") && err.contains('3') && err.ends_with(": no output device"), "{err}");
        let missing = run(&mut std::process::Command::new("/no/such/player"), "pop", Duration::from_secs(5));
        assert!(missing.unwrap_err().starts_with("could not run afplay for the pop sound"));
    }

    #[test]
    fn off_makes_no_sound() {
        assert!(wav(FinishSound::Off).is_none());
        assert!(ensure_wav(&temp_dir("sound-off"), FinishSound::Off).is_err());
    }

    #[test]
    fn each_sound_is_a_16_bit_mono_wav_as_long_as_its_tones() {
        for (sound, secs) in [(FinishSound::Chime, 0.82), (FinishSound::Bell, 1.2), (FinishSound::Pop, 0.12)] {
            let b = wav(sound).unwrap();
            assert_eq!(&b[..4], b"RIFF");
            assert_eq!(u32_at(&b, 4) as usize, b.len() - 8);
            assert_eq!(&b[8..16], b"WAVEfmt ");
            assert_eq!(u32_at(&b, 16), 16, "fmt chunk size");
            assert_eq!(u16_at(&b, 20), 1, "PCM");
            assert_eq!(u16_at(&b, 22), 1, "mono");
            assert_eq!(u32_at(&b, 24), RATE);
            assert_eq!(u32_at(&b, 28), RATE * 2, "bytes per second");
            assert_eq!(u16_at(&b, 32), 2, "bytes per sample");
            assert_eq!(u16_at(&b, 34), 16, "bits per sample");
            assert_eq!(&b[36..40], b"data");
            assert_eq!(u32_at(&b, 40) as usize, b.len() - 44);
            assert_eq!(samples(&b).len(), (secs * RATE as f64).ceil() as usize, "{sound:?}");
        }
    }

    #[test]
    fn each_sound_is_heard_and_fades_out_without_clicks() {
        for sound in PLAYED {
            let s = samples(&wav(sound).unwrap());
            let peak = s.iter().map(|v| v.unsigned_abs()).max().unwrap() as f64 / i16::MAX as f64;
            let loudest = tones(sound).iter().map(|t| t.gain).fold(0.0, f64::max);
            assert!(peak > loudest * 0.8, "{sound:?} peaks at {peak}");
            let all: f64 = tones(sound).iter().map(|t| t.gain).sum();
            assert!(peak <= all + 0.001, "{sound:?} peaks at {peak}");
            assert!(s.first().unwrap().unsigned_abs() < 10 && s.last().unwrap().unsigned_abs() < 10, "{sound:?} clicks");
        }
    }

    #[test]
    fn the_envelope_ramps_up_over_the_attack_and_down_to_quiet_at_the_end() {
        let s = sounds();
        let tone = &tones(FinishSound::Bell)[0];
        assert_eq!(envelope(s, tone, -0.001), 0.0);
        assert!((envelope(s, tone, 0.0) - s.quiet).abs() < 1e-12);
        assert!((envelope(s, tone, s.attack) - tone.gain).abs() < 1e-12);
        assert!(envelope(s, tone, tone.length - 1e-6) < s.quiet * 1.01);
        assert_eq!(envelope(s, tone, tone.length), 0.0);
    }

    #[test]
    fn sines_and_triangles_keep_their_frequency_and_shape() {
        let sine = &tones(FinishSound::Bell)[0];
        let tri = &tones(FinishSound::Pop)[0];
        for (tone, p) in [(sine, 0.0), (sine, 0.5), (tri, 0.25), (tri, 0.75)] {
            assert!(wave(tone, p).abs() < 1e-9, "{:?} at {p}", tone.wave);
        }
        assert!((wave(sine, 0.25) - 1.0).abs() < 1e-9);
        assert!((wave(tri, 0.5) - 1.0).abs() < 1e-9 && (wave(tri, 0.0) + 1.0).abs() < 1e-9);
        assert!((wave(tri, 0.375) - 0.5).abs() < 1e-9, "a triangle is straight between its corners");
        // The bell's 660 Hz tone crosses zero upwards 660 times a second.
        let s = samples(&wav(FinishSound::Bell).unwrap());
        let first = &s[..RATE as usize / 10];
        let ups = first.windows(2).filter(|w| w[0] < 0 && w[1] >= 0).count();
        assert!((64..=68).contains(&ups), "{ups} upward crossings in 0.1 s");
    }

    #[test]
    fn the_wav_is_written_once_and_put_back_when_it_changed_or_went_missing() {
        let dir = temp_dir("sound-ensure").join("cache");
        let path = ensure_wav(&dir, FinishSound::Pop).unwrap();
        assert_eq!(path, dir.join("pop.wav"));
        let bytes = wav(FinishSound::Pop).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        let written = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::thread::sleep(Duration::from_millis(20));
        ensure_wav(&dir, FinishSound::Pop).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), written, "rewritten though unchanged");
        std::fs::write(&path, b"broken").unwrap();
        ensure_wav(&dir, FinishSound::Pop).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        std::fs::remove_file(&path).unwrap();
        ensure_wav(&dir, FinishSound::Pop).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["pop.wav"], "no temporary file is left");
    }

    #[test]
    fn sounds_made_at_once_all_find_a_whole_file() {
        let dir = temp_dir("sound-together");
        let bytes = wav(FinishSound::Bell).unwrap();
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    let path = ensure_wav(&dir, FinishSound::Bell).unwrap();
                    assert_eq!(std::fs::read(path).unwrap(), bytes);
                });
            }
        });
    }

    #[test]
    fn an_unreadable_wav_path_is_reported() {
        let dir = temp_dir("sound-unreadable");
        std::fs::create_dir_all(dir.join("chime.wav")).unwrap();
        let err = ensure_wav(&dir, FinishSound::Chime).unwrap_err();
        assert!(err.contains("chime.wav"), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn a_process_past_its_time_is_stopped_and_one_on_time_is_waited_for() {
        use std::process::Command;
        let mut slow = Command::new("sleep").arg("5").spawn().unwrap();
        let started = Instant::now();
        let err = wait_for(&mut slow, Duration::from_millis(100)).unwrap_err();
        assert!(err.contains("stopped"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(slow.try_wait().unwrap().is_some(), "still running");
        let mut quick = Command::new("true").spawn().unwrap();
        assert!(wait_for(&mut quick, Duration::from_secs(5)).unwrap().success());
    }
}
