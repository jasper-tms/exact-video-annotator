#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "opencv-python-headless", "numpyimage[all]"]
# ///
"""
Make shifting_texture.mp4, the video align-test.mjs aligns annotations on.

Every frame is the same texture, shifted by the amount in `SHIFTS` (which must
match the test's). The right part is plain, and on the last frame something
stands in front of the texture.
"""
from pathlib import Path

import cv2
import npimage
import numpy as np

SHIFTS = [(0, 0), (1.4, -0.7), (-2.3, 0.6), (3, 2), (1.4, -0.7)]
WIDTH, HEIGHT = 640, 400
BORDER = 40

random = np.random.default_rng(4)
texture = np.full((HEIGHT + 2 * BORDER, WIDTH + 2 * BORDER), 120, np.float32)
for strength, blur in ((60, 2), (90, 5)):
    noise = random.standard_normal(texture.shape).astype(np.float32)
    texture += strength * blur * cv2.GaussianBlur(noise, (0, 0), blur)
texture = np.clip(texture, 20, 235)
texture[:, 480:] = 128

frames = []
for index, (shift_x, shift_y) in enumerate(SHIFTS):
    transform = np.float32([[1, 0, shift_x - BORDER], [0, 1, shift_y - BORDER]])
    frame = cv2.warpAffine(texture, transform, (WIDTH, HEIGHT), flags=cv2.INTER_CUBIC)
    if index == len(SHIFTS) - 1:
        frame[150:260, 215:240] = 30
    frame = np.clip(frame, 0, 255).round().astype(np.uint8)
    frames.append(np.repeat(frame[..., None], 3, axis=2))
npimage.save_video(np.stack(frames), Path(__file__).with_name('shifting_texture.mp4'),
                   framerate=10, crf=12, overwrite=True)
