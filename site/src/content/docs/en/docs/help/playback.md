---
title: Playback
description: When a video or Live Photo won't play.
sidebar:
  order: 3
---

Only **HEVC (H.265)** video is stored: non-HEVC uploads are converted to HEVC during processing (the original file is replaced). A non-HEVC video that's too long or too large to convert is kept as-is. Playback always uses the original, so a browser that can't decode that codec can't play it.

| Content | Browsers that decode HEVC (Safari, Chrome and Edge on Mac / Windows, …) | Browsers that don't (e.g. Firefox) |
|---|---|---|
| Regular video | Plays the original | Won't play |
| Live Photo motion | Plays | Shows the still photo only |

The motion part of Live Photos isn't transcoded: doing it for every photo would double the processing cost for a few seconds of video each.

## Also

- **HEIC photos** display in every browser (you see the processed WebP preview). Only layering the original when zoomed differs: outside Safari, a high-resolution preview is generated in the background instead. See [Browsing › Full resolution](../../guide/browse/#full-resolution-hd).
