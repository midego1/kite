# macOS spike benchmarks on GitHub-hosted runners (macos-26, Apple M1 Virtual, 3 vCPU, 7 GB, 1024x768 virtual display at 60 Hz)

These are GitHub-hosted runner numbers (a VirtualMac2,1 VM on Apple Silicon, virtual GPU), not a physical Mac.
Branch bench/macos-spikes. Swift spike = spike/macos-swift @ 52106995; GPUI spike = spike/macos-gpui @ 74651924.

## Run r1: https://github.com/midego1/kite/actions/runs/49136298807

### swift-warm
```
Machine: cpu=Apple M1 (Virtual), display_hz=60, macos=26.7.3, memory_gb=7, model=VirtualMac2 1
Dataset: 50000 messages, 24907 conversations
Runs: 6

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 739 | 2418 | 2899 | ≤ 150 ms (p95) | FAIL |
| thread_open_data | 40 | 0.8 | 2.3 | 7.8 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered | 40 | 17.6 | 102 | 1032 | ≤ 50.0 ms (p95) | FAIL |
| search_keystroke (auto) | 55 | 29.3 | 98.1 | 147 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (layout) | 8 | 81.3 | 153 | 165 | ≤ 100 ms (p95) | FAIL |
| scroll_fps (bench) | 2 | 45.8 | 57.3 | 33.0 | ≥ 58.2 fps (display 60.0 Hz) | FAIL |
| scroll_worst_frame_ms (bench) | 2 | 132 | 211 | 220 | ≤ 25.0 ms (p95) | FAIL |
| scroll_hitch_pct (bench) | 2 | 15.7 | 28.0 | 29.3 | ≤ 1 % | FAIL |
| bench_done | 1 | 0.0 | 0.0 | 0.0 | – | info |

```

### swift-cold
```
Machine: cpu=Apple M1 (Virtual), display_hz=60, macos=26.7.3, memory_gb=7, model=VirtualMac2 1
Dataset: 50000 messages, 24907 conversations
Runs: 6

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (cold) | 5 | 4542 | 5171 | 5231 | ≤ 400 ms (p95) | FAIL |
| launch_first_rows (warm) | 1 | 296 | 296 | 296 | ≤ 150 ms (p95) | FAIL |
| thread_open_data | 40 | 1.4 | 2.6 | 3.8 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered | 40 | 15.3 | 43.8 | 98.9 | ≤ 50.0 ms (p95) | pass |
| search_keystroke (auto) | 55 | 30.2 | 152 | 519 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (layout) | 8 | 95.3 | 197 | 216 | ≤ 100 ms (p95) | FAIL |
| scroll_fps (bench) | 2 | 47.6 | 55.9 | 38.4 | ≥ 58.2 fps (display 60.0 Hz) | FAIL |
| scroll_worst_frame_ms (bench) | 2 | 275 | 431 | 449 | ≤ 25.0 ms (p95) | FAIL |
| scroll_hitch_pct (bench) | 2 | 13.0 | 22.4 | 23.4 | ≤ 1 % | FAIL |
| bench_done | 1 | 0.0 | 0.0 | 0.0 | – | info |

```

### gpui-warm
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 234 | 1227 | 1553 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.1 | 0.9 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.0 | 0.2 | 1.2 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (native) | 26 | 0.7 | 3.5 | 6.7 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (native) | 16 | 19.5 | 558 | 1951 | ≤ 50.0 ms (p95) | FAIL |
| view_switch (headless) | 60 | 0.2 | 0.8 | 1.4 | ≤ 100 ms (p95) | pass |
| db_open_first_screen (headless) | 60 | 2.1 | 4.7 | 37.9 | – | info |
| search_query (headless) | 165 | 25.2 | 89.1 | 140 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 3.1 | 6.2 | 7.5 | ≤ 30.0 ms (p95) | pass |
```

### gpui-cold
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (cold) | 5 | 3581 | 4610 | 4754 | ≤ 400 ms (p95) | FAIL |
| launch_first_rows (warm) | 1 | 204 | 204 | 204 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.1 | 0.3 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.0 | 1.0 | 2.2 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (native) | 18 | 1.5 | 6.1 | 6.5 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (native) | 8 | 21.0 | 34.5 | 35.4 | ≤ 50.0 ms (p95) | pass |
| view_switch (headless) | 60 | 0.2 | 0.9 | 9.7 | ≤ 100 ms (p95) | pass |
| db_open_first_screen (headless) | 60 | 1.9 | 5.2 | 44.1 | – | info |
| search_query (headless) | 165 | 17.8 | 67.8 | 494 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 2.8 | 5.2 | 6.1 | ≤ 30.0 ms (p95) | pass |
```

### gpui-webview
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 312 | 611 | 700 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.1 | 0.6 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.0 | 0.1 | 1.0 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (webview) | 40 | 0.4 | 0.9 | 1.1 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (webview) | 40 | 6.8 | 41.6 | 346 | ≤ 50.0 ms (p95) | pass |
| search_keystroke (auto) | 2 | 77.0 | 98.8 | 101 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (headless) | 60 | 0.2 | 0.7 | 0.9 | ≤ 100 ms (p95) | pass |
| view_switch (layout) | 1 | 10.3 | 10.3 | 10.3 | ≤ 100 ms (p95) | pass |
| db_open_first_screen (headless) | 60 | 2.7 | 6.3 | 20.5 | – | info |
| search_query (headless) | 165 | 17.0 | 61.1 | 136 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 2.3 | 3.6 | 5.8 | ≤ 30.0 ms (p95) | pass |
```

## Run r2: https://github.com/midego1/kite/actions/runs/49137787372

### swift-warm
```
Machine: cpu=Apple M1 (Virtual), display_hz=60, macos=26.7.3, memory_gb=7, model=VirtualMac2 1
Dataset: 50000 messages, 24907 conversations
Runs: 6

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 562 | 1769 | 2123 | ≤ 150 ms (p95) | FAIL |
| thread_open_data | 40 | 0.7 | 1.6 | 8.4 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered | 40 | 15.6 | 74.6 | 883 | ≤ 50.0 ms (p95) | FAIL |
| search_keystroke (auto) | 55 | 26.6 | 93.9 | 130 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (layout) | 8 | 78.0 | 103 | 107 | ≤ 100 ms (p95) | FAIL |
| scroll_fps (bench) | 2 | 58.4 | 59.5 | 57.2 | ≥ 58.2 fps (display 60.0 Hz) | pass |
| scroll_worst_frame_ms (bench) | 2 | 144 | 241 | 252 | ≤ 25.0 ms (p95) | FAIL |
| scroll_hitch_pct (bench) | 2 | 0.5 | 0.7 | 0.7 | ≤ 1 % | pass |
| bench_done | 1 | 0.0 | 0.0 | 0.0 | – | info |

```

### swift-cold
```
Machine: cpu=Apple M1 (Virtual), display_hz=60, macos=26.7.3, memory_gb=7, model=VirtualMac2 1
Dataset: 50000 messages, 24907 conversations
Runs: 6

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (cold) | 5 | 4032 | 5084 | 5153 | ≤ 400 ms (p95) | FAIL |
| launch_first_rows (warm) | 1 | 793 | 793 | 793 | ≤ 150 ms (p95) | FAIL |
| thread_open_data | 40 | 1.4 | 2.2 | 5.7 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered | 40 | 13.0 | 33.4 | 322 | ≤ 50.0 ms (p95) | pass |
| search_keystroke (auto) | 55 | 27.4 | 144 | 470 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (layout) | 8 | 91.3 | 111 | 112 | ≤ 100 ms (p95) | FAIL |
| scroll_fps (bench) | 2 | 58.5 | 59.1 | 57.8 | ≥ 58.2 fps (display 60.0 Hz) | pass |
| scroll_worst_frame_ms (bench) | 2 | 69.8 | 98.7 | 102 | ≤ 25.0 ms (p95) | FAIL |
| scroll_hitch_pct (bench) | 2 | 1.7 | 2.0 | 2.1 | ≤ 1 % | FAIL |
| bench_done | 1 | 0.0 | 0.0 | 0.0 | – | info |

```

### gpui-warm
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 265 | 486 | 546 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.1 | 2.8 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.0 | 0.2 | 2.7 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (native) | 21 | 0.7 | 2.7 | 3.1 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (native) | 11 | 22.1 | 341 | 513 | ≤ 50.0 ms (p95) | FAIL |
| view_switch (headless) | 60 | 0.3 | 1.1 | 1.6 | ≤ 100 ms (p95) | pass |
| db_open_first_screen (headless) | 60 | 2.5 | 5.1 | 24.8 | – | info |
| search_query (headless) | 165 | 16.3 | 57.0 | 190 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 2.3 | 3.4 | 3.7 | ≤ 30.0 ms (p95) | pass |
```

### gpui-cold
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (cold) | 5 | 3210 | 4431 | 4640 | ≤ 400 ms (p95) | FAIL |
| launch_first_rows (warm) | 1 | 349 | 349 | 349 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.2 | 0.5 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.1 | 0.9 | 1.7 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (native) | 21 | 2.0 | 6.2 | 7.6 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (native) | 11 | 21.4 | 441 | 460 | ≤ 50.0 ms (p95) | FAIL |
| view_switch (headless) | 60 | 0.2 | 1.0 | 12.4 | ≤ 100 ms (p95) | pass |
| db_open_first_screen (headless) | 60 | 2.1 | 3.6 | 33.0 | – | info |
| search_query (headless) | 165 | 18.5 | 74.6 | 440 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 2.4 | 3.9 | 7.1 | ≤ 30.0 ms (p95) | pass |
```

### gpui-webview
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 262 | 662 | 727 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.1 | 0.3 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.0 | 0.1 | 1.3 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (webview) | 40 | 0.4 | 0.7 | 1.3 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (webview) | 40 | 7.0 | 60.5 | 275 | ≤ 50.0 ms (p95) | FAIL |
| search_keystroke (auto) | 2 | 70.7 | 102 | 106 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (headless) | 60 | 0.2 | 0.8 | 1.4 | ≤ 100 ms (p95) | pass |
| view_switch (layout) | 2 | 23.1 | 31.0 | 31.9 | ≤ 100 ms (p95) | pass |
| scroll_fps (bench) | 2 | 59.0 | 59.7 | 58.2 | ≥ 58.2 fps (display 60.0 Hz) | pass |
| scroll_worst_frame_ms (bench) | 2 | 91.0 | 143 | 148 | ≤ 25.0 ms (p95) | FAIL |
| scroll_hitch_pct (bench) | 2 | 0.5 | 0.7 | 0.7 | ≤ 1 % | pass |
| db_open_first_screen (headless) | 60 | 1.9 | 4.9 | 14.2 | – | info |
| search_query (headless) | 165 | 16.5 | 59.8 | 100 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 2.1 | 3.1 | 3.6 | ≤ 30.0 ms (p95) | pass |
```

## Run r3: https://github.com/midego1/kite/actions/runs/49139784577

### swift-warm
```
Machine: cpu=Apple M1 (Virtual), display_hz=60, macos=26.7.3, memory_gb=7, model=VirtualMac2 1
Dataset: 50000 messages, 24907 conversations
Runs: 6

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 585 | 1679 | 2026 | ≤ 150 ms (p95) | FAIL |
| thread_open_data | 40 | 0.6 | 2.3 | 12.5 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered | 40 | 18.3 | 70.9 | 760 | ≤ 50.0 ms (p95) | FAIL |
| search_keystroke (auto) | 55 | 24.9 | 86.7 | 140 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (layout) | 8 | 76.3 | 161 | 191 | ≤ 100 ms (p95) | FAIL |
| scroll_fps (bench) | 2 | 55.9 | 58.9 | 52.6 | ≥ 58.2 fps (display 60.0 Hz) | FAIL |
| scroll_worst_frame_ms (bench) | 2 | 143 | 231 | 240 | ≤ 25.0 ms (p95) | FAIL |
| scroll_hitch_pct (bench) | 2 | 3.2 | 5.5 | 5.7 | ≤ 1 % | FAIL |
| bench_done | 1 | 0.0 | 0.0 | 0.0 | – | info |

```

### swift-cold
```
Machine: cpu=Apple M1 (Virtual), display_hz=60, macos=26.7.3, memory_gb=7, model=VirtualMac2 1
Dataset: 50000 messages, 24907 conversations
Runs: 6

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (cold) | 5 | 3787 | 4164 | 4194 | ≤ 400 ms (p95) | FAIL |
| launch_first_rows (warm) | 1 | 679 | 679 | 679 | ≤ 150 ms (p95) | FAIL |
| thread_open_data | 40 | 1.5 | 2.8 | 4.5 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered | 40 | 15.7 | 34.2 | 214 | ≤ 50.0 ms (p95) | pass |
| search_keystroke (auto) | 55 | 29.2 | 186 | 632 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (layout) | 8 | 65.1 | 124 | 131 | ≤ 100 ms (p95) | FAIL |
| scroll_fps (bench) | 2 | 59.4 | 59.9 | 58.8 | ≥ 58.2 fps (display 60.0 Hz) | pass |
| scroll_worst_frame_ms (bench) | 2 | 51.9 | 83.5 | 87.1 | ≤ 25.0 ms (p95) | FAIL |
| scroll_hitch_pct (bench) | 2 | 0.3 | 0.6 | 0.7 | ≤ 1 % | pass |
| bench_done | 1 | 0.0 | 0.0 | 0.0 | – | info |

```

### gpui-warm
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 276 | 321 | 325 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.2 | 3.3 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.1 | 0.4 | 60.1 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (native) | 21 | 0.5 | 3.0 | 6.5 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (native) | 11 | 21.9 | 893 | 1028 | ≤ 50.0 ms (p95) | FAIL |
| view_switch (headless) | 60 | 0.2 | 1.7 | 2.8 | ≤ 100 ms (p95) | pass |
| db_open_first_screen (headless) | 60 | 3.8 | 8.1 | 22.5 | – | info |
| search_query (headless) | 165 | 18.2 | 66.7 | 150 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 3.0 | 5.8 | 8.4 | ≤ 30.0 ms (p95) | pass |
```

### gpui-cold
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (cold) | 5 | 3413 | 5108 | 5505 | ≤ 400 ms (p95) | FAIL |
| launch_first_rows (warm) | 1 | 314 | 314 | 314 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.2 | 0.7 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.1 | 1.3 | 83.2 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (native) | 18 | 1.8 | 3.9 | 4.3 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (native) | 8 | 25.0 | 38.0 | 43.3 | ≤ 50.0 ms (p95) | pass |
| view_switch (headless) | 60 | 0.3 | 2.0 | 18.1 | ≤ 100 ms (p95) | pass |
| db_open_first_screen (headless) | 60 | 3.5 | 9.4 | 40.9 | – | info |
| search_query (headless) | 165 | 23.2 | 86.3 | 520 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 2.9 | 5.0 | 7.9 | ≤ 30.0 ms (p95) | pass |
```

### gpui-webview
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 280 | 560 | 650 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.1 | 0.4 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.0 | 0.1 | 1.3 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (webview) | 40 | 0.4 | 0.9 | 1.2 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (webview) | 40 | 7.0 | 44.9 | 508 | ≤ 50.0 ms (p95) | pass |
| search_keystroke (auto) | 2 | 86.0 | 126 | 130 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (headless) | 60 | 0.2 | 0.7 | 1.1 | ≤ 100 ms (p95) | pass |
| view_switch (layout) | 1 | 34.2 | 34.2 | 34.2 | ≤ 100 ms (p95) | pass |
| scroll_fps (bench) | 1 | 59.4 | 59.4 | 59.4 | ≥ 58.2 fps (display 60.0 Hz) | pass |
| scroll_worst_frame_ms (bench) | 1 | 39.3 | 39.3 | 39.3 | ≤ 25.0 ms (p95) | FAIL |
| scroll_hitch_pct (bench) | 1 | 0.7 | 0.7 | 0.7 | ≤ 1 % | pass |
| db_open_first_screen (headless) | 60 | 1.6 | 4.3 | 39.1 | – | info |
| search_query (headless) | 165 | 17.8 | 63.8 | 95.1 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 2.9 | 4.5 | 7.2 | ≤ 30.0 ms (p95) | pass |
```

## Run r4: https://github.com/midego1/kite/actions/runs/49141542410

### swift-warm
```
Machine: cpu=Apple M1 (Virtual), display_hz=60, macos=26.7.3, memory_gb=7, model=VirtualMac2 1
Dataset: 50000 messages, 24907 conversations
Runs: 6

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 707 | 2540 | 3108 | ≤ 150 ms (p95) | FAIL |
| thread_open_data | 40 | 0.6 | 1.4 | 7.1 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered | 40 | 18.9 | 94.0 | 1036 | ≤ 50.0 ms (p95) | FAIL |
| search_keystroke (auto) | 55 | 25.8 | 88.2 | 158 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (layout) | 8 | 62.3 | 117 | 132 | ≤ 100 ms (p95) | FAIL |
| scroll_fps (bench) | 2 | 58.0 | 59.3 | 56.6 | ≥ 58.2 fps (display 60.0 Hz) | FAIL |
| scroll_worst_frame_ms (bench) | 2 | 106 | 165 | 172 | ≤ 25.0 ms (p95) | FAIL |
| scroll_hitch_pct (bench) | 2 | 1.2 | 1.4 | 1.4 | ≤ 1 % | FAIL |
| bench_done | 1 | 0.0 | 0.0 | 0.0 | – | info |

```

### swift-cold
```
Machine: cpu=Apple M1 (Virtual), display_hz=60, macos=26.7.3, memory_gb=7, model=VirtualMac2 1
Dataset: 50000 messages, 24907 conversations
Runs: 6

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (cold) | 5 | 3877 | 5137 | 5388 | ≤ 400 ms (p95) | FAIL |
| launch_first_rows (warm) | 1 | 464 | 464 | 464 | ≤ 150 ms (p95) | FAIL |
| thread_open_data | 40 | 1.3 | 2.1 | 3.5 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered | 40 | 15.1 | 34.9 | 87.9 | ≤ 50.0 ms (p95) | pass |
| search_keystroke (auto) | 55 | 27.8 | 150 | 543 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (layout) | 8 | 64.0 | 104 | 106 | ≤ 100 ms (p95) | FAIL |
| scroll_fps (bench) | 2 | 59.1 | 59.9 | 58.2 | ≥ 58.2 fps (display 60.0 Hz) | pass |
| scroll_worst_frame_ms (bench) | 2 | 86.7 | 150 | 157 | ≤ 25.0 ms (p95) | FAIL |
| scroll_hitch_pct (bench) | 2 | 0.3 | 0.7 | 0.7 | ≤ 1 % | pass |
| bench_done | 1 | 0.0 | 0.0 | 0.0 | – | info |

```

### gpui-warm
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 287 | 533 | 607 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.1 | 0.7 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.0 | 0.4 | 1.6 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (native) | 18 | 0.8 | 5.9 | 6.6 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (native) | 8 | 24.6 | 32.9 | 33.3 | ≤ 50.0 ms (p95) | pass |
| view_switch (headless) | 60 | 0.2 | 0.7 | 2.7 | ≤ 100 ms (p95) | pass |
| db_open_first_screen (headless) | 60 | 1.8 | 5.5 | 29.7 | – | info |
| search_query (headless) | 165 | 18.6 | 68.3 | 241 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 3.1 | 6.5 | 7.9 | ≤ 30.0 ms (p95) | pass |
```

### gpui-cold
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (cold) | 5 | 3240 | 4300 | 4338 | ≤ 400 ms (p95) | FAIL |
| launch_first_rows (warm) | 1 | 277 | 277 | 277 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.1 | 0.1 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.0 | 0.6 | 1.3 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (native) | 21 | 1.7 | 3.3 | 6.2 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (native) | 11 | 26.2 | 972 | 1441 | ≤ 50.0 ms (p95) | FAIL |
| view_switch (headless) | 60 | 0.1 | 0.8 | 9.7 | ≤ 100 ms (p95) | pass |
| db_open_first_screen (headless) | 60 | 1.4 | 4.5 | 26.0 | – | info |
| search_query (headless) | 165 | 17.0 | 64.0 | 483 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 2.6 | 4.3 | 5.3 | ≤ 30.0 ms (p95) | pass |
```

### gpui-webview
```
Machine: cpu=Apple M1 (Virtual), display_hz=0, macos=26.7.3, memory_gb=7, model=VirtualMac2 1, stack=gpui
Dataset: 50000 messages, 24907 conversations
Runs: 7

| Metric | n | p50 | p95 | worst | Budget | Verdict |
|---|---:|---:|---:|---:|---|---|
| launch_first_rows (warm) | 6 | 286 | 627 | 687 | ≤ 150 ms (p95) | FAIL |
| thread_open_data (headless-html) | 600 | 0.0 | 0.1 | 0.3 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (headless-native) | 600 | 0.0 | 0.1 | 0.9 | ≤ 16.0 ms (p95) | pass |
| thread_open_data (webview) | 40 | 0.3 | 0.6 | 1.6 | ≤ 16.0 ms (p95) | pass |
| thread_open_rendered (webview) | 40 | 6.5 | 45.8 | 362 | ≤ 50.0 ms (p95) | pass |
| search_keystroke (auto) | 2 | 76.6 | 98.2 | 101 | ≤ 30.0 ms (p95) | FAIL |
| view_switch (headless) | 60 | 0.2 | 0.7 | 1.4 | ≤ 100 ms (p95) | pass |
| view_switch (layout) | 4 | 795 | 2213 | 2328 | ≤ 100 ms (p95) | FAIL |
| scroll_fps (bench) | 2 | 59.2 | 59.9 | 58.4 | ≥ 58.2 fps (display 60.0 Hz) | pass |
| scroll_worst_frame_ms (bench) | 2 | 86.5 | 146 | 153 | ≤ 25.0 ms (p95) | FAIL |
| scroll_hitch_pct (bench) | 2 | 0.2 | 0.3 | 0.3 | ≤ 1 % | pass |
| db_open_first_screen (headless) | 60 | 2.7 | 8.0 | 17.9 | – | info |
| search_query (headless) | 165 | 17.1 | 60.9 | 98.9 | ≤ 30.0 ms (p95) | FAIL |
| search_query (headless-fast) | 165 | 2.4 | 3.5 | 4.2 | ≤ 30.0 ms (p95) | pass |
```
