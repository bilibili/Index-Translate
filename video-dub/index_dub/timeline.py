"""Assemble dubbed segments back onto the original timeline."""

import os

import numpy as np
import soundfile as sf

from . import media


def _fit_segment_file(dub_wav, slot_dur, workdir, idx, sr, max_stretch=1.5):
    """Time-stretch a dubbed segment to fit its slot; returns a path at sr.

    ratio = dub_dur / slot_dur (>1 means the dub is too long and is sped up;
    <1 means the dub is shorter and is slowed down to stretch and fill the slot).
    The stretch factor is clamped to [1.0 / max_stretch, max_stretch].
    Any segment still exceeding its slot after maximum acceleration is
    truncated; silence naturally follows if a segment cannot stretch enough.
    """
    dub_dur = sf.info(dub_wav).duration
    ratio = dub_dur / max(slot_dur, 1e-3)
    cur = dub_wav
    if abs(ratio - 1.0) > 0.05:
        stretch = min(max(ratio, 1.0 / max_stretch), max_stretch)
        cur = os.path.join(workdir, f"fit_{idx:04d}.wav")
        media.speed_to_duration(dub_wav, cur, stretch, sr)
    if sf.info(cur).samplerate != sr:
        out = os.path.join(workdir, f"rs_{idx:04d}.wav")
        media.run(["ffmpeg", "-y", "-i", cur, "-ac", "1", "-ar", str(sr),
                   "-c:a", "pcm_s16le", out])
        cur = out
    return cur


def _read_mono(wav, cap):
    y, _ = sf.read(wav, frames=cap)
    if y.ndim > 1:
        y = y.mean(axis=1)
    return y.astype(np.float32)


def _fitted_slots(spans, dub_wavs, n, workdir, sr, max_stretch):
    for i, ((s, e), wav) in enumerate(zip(spans, dub_wavs)):
        if wav is None:  # segment failed to dub; slot stays silent/instrumental
            continue
        # Round VAD timestamps consistently at shared sample boundaries.
        start_i = round(s * sr)
        end_i = min(n, round(e * sr))
        if i + 1 < len(spans):  # never bleed into the next segment
            end_i = min(end_i, round(spans[i + 1][0] * sr))
        cap = end_i - start_i
        if cap <= 0:
            continue
        fitted = _fit_segment_file(wav, e - s, workdir, i, sr, max_stretch)
        yield start_i, fitted, cap


def build_track(spans, dub_wavs, total_dur, workdir, sr=24000, max_stretch=1.5):
    """Place each dubbed wav at its original span; returns (samples, sr)."""
    n = int(total_dur * sr)
    track = np.zeros(n, dtype=np.float32)
    for start, wav, cap in _fitted_slots(spans, dub_wavs, n, workdir, sr, max_stretch):
        samples = _read_mono(wav, cap)
        track[start:start + len(samples)] += samples
    peak = np.abs(track).max()
    if peak > 0.99:  # avoid clipping after adds
        track *= 0.99 / peak
    return track, sr


def write_track(path, spans, dub_wavs, total_dur, workdir, sr=24000, max_stretch=1.5):
    """Write sorted, non-overlapping slots to a PCM16 WAV without a full track."""
    n = int(total_dur * sr)
    # Adjacent clips are capped at the next start, so the global peak is
    # the largest *placed* sample. Reuse fitted files to avoid running the
    # time stretch twice or keeping all decoded samples in memory.
    fitted = list(_fitted_slots(spans, dub_wavs, n, workdir, sr, max_stretch))
    peak = 0.0
    for _, wav, cap in fitted:
        samples = _read_mono(wav, cap)
        if samples.size:
            peak = max(peak, np.abs(samples).max())

    with sf.SoundFile(path, "w", samplerate=sr, channels=1, subtype="PCM_16") as out:
        for start, wav, cap in fitted:
            samples = _read_mono(wav, cap)
            if peak > 0.99:
                samples *= 0.99 / peak
            out.seek(start)
            out.write(samples)
        # WAV seeks fill gaps with silence, including an entirely empty mix.
        if out.tell() < n:
            out.seek(n - 1)
            out.write(np.zeros(1, dtype=np.float32))
