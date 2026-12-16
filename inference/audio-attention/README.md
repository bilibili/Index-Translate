# Qwen3-Omni audio attention on Transformers 5.6.0

Use this optional patch for SDPA or eager attention when a deployment must stay
on Transformers 5.6.0. The [Omni loader](https://huggingface.co/IndexTeam/Index-Translate-omni-2B/blob/main/index_omni/loader.py#L153-L155)
checks that exact version. For environments that can upgrade, the
[5.9.0 implementation](https://github.com/huggingface/transformers/blob/v5.9.0/src/transformers/models/qwen3_omni_moe/modeling_qwen3_omni_moe.py#L544-L588)
already processes each interval separately.

In [5.6.0](https://github.com/huggingface/transformers/blob/v5.6.0/src/transformers/models/qwen3_omni_moe/modeling_qwen3_omni_moe.py#L744-L760),
the audio encoder computes cumulative boundaries (`cu_seqlens`). SDPA and
eager attention ignore those boundaries when processing one flat sequence.
This can connect windows in a long clip or clips packed into a single call.
The released [Echo](https://huggingface.co/IndexTeam/Index-Echo-S2TT-2B/blob/main/infer.py#L89-L97)
and [Omni](https://huggingface.co/IndexTeam/Index-Translate-omni-2B/blob/main/index_omni/audio_encoding_2b35b.py#L9-L27)
wrappers call the encoder separately for each clip, which already isolates recordings.

## Choose the window before applying the patch

**Long recordings can produce different transcripts after patching.** The patch
makes the configured window effective. For the released audio configs with
100 mel frames per second and `n_window=50`, set the following on the audio
encoder config **before** constructing `Qwen3OmniMoeAudioEncoder`.

| Desired behavior | Setting |
|---|---|
| Independent 8-second windows | `audio_config.n_window_infer = 800` |
| Full context within each clip up to 300 seconds | `audio_config.n_window_infer = 30000` |

Keep the per-clip calls, or supply one true mel length per clip in `feature_lens`
when packing features along the time axis. A single combined length loses the
recording boundaries. Longer windows require more compute. Compare long-audio
ASR and translation quality on your checkpoint before changing production settings.

## Apply and test

Run from the repository root in a **dedicated virtual environment** with
PyTorch and the original Transformers 5.6.0 wheel installed. This edits one file
in that environment. Restart any process that has already imported Transformers.

```bash
set -e
python -c 'import transformers as t; assert t.__version__ == "5.6.0", t.__version__'
root=$(python -c 'import pathlib, transformers as t; print(pathlib.Path(t.__file__).parents[1])')
fix="$PWD/inference/audio-attention/qwen3-audio-5.6.0.patch"
(cd "$root" && git apply --check "$fix" && git apply "$fix")
python inference/audio-attention/test_audio_attention.py
```

To undo the patch in the same shell, run
`(cd "$root" && git apply --reverse "$fix")` and restart the process.

The offline CPU test uses a tiny randomly initialized tower. It checks packed
versus separate outputs, cross-clip gradients, both window settings, and a
subsecond clip with fixed convolution padding. It needs no model downloads.
The same test can be run directly on 5.9.0. The patch leaves the variable-length
FlashAttention path unchanged.
