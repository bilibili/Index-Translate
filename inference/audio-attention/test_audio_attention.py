"""Offline CPU checks for the installed Qwen3-Omni audio encoder."""

import unittest

import torch
from transformers.models.qwen3_omni_moe.modeling_qwen3_omni_moe import (
    Qwen3OmniMoeAudioEncoder,
    Qwen3OmniMoeAudioEncoderConfig,
)


def make_tower(backend, window):
    config = Qwen3OmniMoeAudioEncoderConfig(
        num_mel_bins=128,
        n_window=50,
        n_window_infer=window,
        encoder_layers=2,
        d_model=64,
        encoder_attention_heads=4,
        encoder_ffn_dim=128,
        downsample_hidden_size=16,
        output_dim=64,
        attn_implementation=backend,
    )
    tower = Qwen3OmniMoeAudioEncoder(config).eval()
    if tower.layers[0].self_attn.config._attn_implementation != backend:
        raise RuntimeError(f"Audio tower did not select {backend}")
    return tower


def encode(tower, *clips):
    lengths = torch.tensor([x.shape[1] for x in clips])
    return tower(input_features=torch.cat(clips, dim=1), feature_lens=lengths).last_hidden_state


class AudioAttentionTest(unittest.TestCase):
    def setUp(self):
        self.addCleanup(torch.set_rng_state, torch.get_rng_state())
        torch.manual_seed(313)

    def test_packed_clips_keep_separate_outputs_and_gradients(self):
        # Unequal lengths, a partial last chunk, and both window policies.
        for backend in ("sdpa", "eager"):
            for window in (800, 30000):
                with self.subTest(backend=backend, window=window):
                    tower = make_tower(backend, window)
                    a = torch.randn(128, 1763, requires_grad=True)
                    b = torch.randn(128, 317, requires_grad=True)
                    with torch.no_grad():
                        first, second = encode(tower, a), encode(tower, b)
                        changed = encode(tower, a, -b)[:len(first)]
                    packed = encode(tower, a, b)
                    grad_a, grad_b = torch.autograd.grad(packed[0, 0], (a, b))
                    self.assertGreater(grad_a.abs().max().item(), 0)
                    self.assertEqual(grad_b.abs().max().item(), 0)
                    torch.testing.assert_close(packed, torch.cat([first, second]), atol=1e-8, rtol=1e-5)
                    torch.testing.assert_close(packed[:len(first)], changed, atol=0, rtol=0)

    def test_one_recording_respects_the_configured_window(self):
        for backend in ("sdpa", "eager"):
            for window in (800, 30000):
                with self.subTest(backend=backend, window=window):
                    tower = make_tower(backend, window)
                    a = torch.randn(128, 800)
                    b = torch.randn(128, 800, requires_grad=True)
                    with torch.no_grad():
                        n = len(encode(tower, a))
                        changed = encode(tower, torch.cat([a, -b], dim=1))[:n]
                    first = encode(tower, torch.cat([a, b], dim=1))[:n]
                    grad_b, = torch.autograd.grad(first[0, 0], b)
                    if window == 800:
                        self.assertEqual(grad_b.abs().max().item(), 0)
                        torch.testing.assert_close(first, changed, atol=0, rtol=0)
                    else:
                        self.assertGreater(grad_b.abs().max().item(), 0)
                        self.assertGreater((first - changed).abs().max().item(), 0)

    def test_subsecond_clip_with_fixed_convolution_padding(self):
        # Keep the same batch shape. Encoding a 58-frame clip alone changes
        # the CNN's right padding compared with a batch containing a full chunk.
        for backend in ("sdpa", "eager"):
            with self.subTest(backend=backend), torch.no_grad():
                tower = make_tower(backend, 800)
                short, long = torch.randn(128, 58), torch.randn(128, 317)
                n = len(encode(tower, short))
                original = encode(tower, short, long)[:n]
                changed = encode(tower, short, -long)[:n]
                torch.testing.assert_close(original, changed, atol=0, rtol=0)


if __name__ == "__main__":
    torch.set_num_threads(1)
    unittest.main(verbosity=2)
