## M. Out-of-sample pricing test (leave-one-station-out, 3-day windows, forecast 1 day ahead)

422 windows × 4 possible lines each. Brier score: lower is better; 0.25 = coin flip.

| method | Brier |
|---|---|
| fixed0.6_models | 0.378 |
| fitted_point_models | 0.245 |
| fitted_spread | 0.224 |
| fitted_spread_models | 0.227 |
| climatology_50 | 0.250 |

Reliability (when the method said p, how often was it YES):

| method | 0–20% | 20–40% | 40–60% | 60–80% | 80–100% |
|---|---|---|---|---|---|
| fixed0.6_models | said 0% → 51% (n 758) | said 27% → 58% (n 519) | said 50% → 74% (n 173) | said 72% → 86% (n 210) | said 100% → 89% (n 28) |
| fitted_point_models | said 0% → 39% (n 218) | said 28% → 43% (n 295) | said 50% → 56% (n 301) | said 72% → 64% (n 513) | said 100% → 86% (n 361) |
| fitted_spread | said 10% → 39% (n 244) | said 32% → 33% (n 132) | said 49% → 49% (n 363) | said 68% → 69% (n 635) | said 84% → 85% (n 314) |
| fitted_spread_models | said 10% → 39% (n 195) | said 32% → 44% (n 295) | said 50% → 56% (n 656) | said 68% → 80% (n 434) | said 82% → 90% (n 108) |

## N. How uncertain is one storm? spread of the ratio (log units) by region

| region | n | median factor | typical miss (×/÷, IQR half-width) |
|---|---|---|---|
| AK-coastal | 90 | 0.74 | ×/÷ 1.62 |
| AK-interior | 32 | 0.95 | ×/÷ 1.41 |
| Hokkaido | 29 | 1.18 | ×/÷ 1.23 |
| PNW | 80 | 0.93 | ×/÷ 1.74 |
| Rockies-CO | 50 | 1.21 | ×/÷ 1.40 |
| Rockies-UT | 83 | 1.35 | ×/÷ 1.44 |
| Rockies-WY | 30 | 1.15 | ×/÷ 1.46 |
| Sierra | 28 | 1.21 | ×/÷ 1.45 |

## O. Fitted factors on all data (region shrunk toward pooled, K=15) and temperature-band adjustment

pooled median factor 1.12 (n 422)
- band cold: n 287, multiplier ×1.10
- band mild: n 106, multiplier ×0.74
- band warm: n 29, multiplier ×0.32

| region | n | raw median | shrunk factor (all temps) | cold (<−1.5 °C) | mild (−1.5..+0.5) |
|---|---|---|---|---|---|
| AK-coastal | 90 | 0.74 | 0.78 | 0.86 | 0.58 |
| AK-interior | 32 | 0.95 | 1.00 | 1.10 | 0.74 |
| Hokkaido | 29 | 1.18 | 1.16 | 1.27 | 0.86 |
| PNW | 80 | 0.93 | 0.96 | 1.05 | 0.71 |
| Rockies-CO | 50 | 1.21 | 1.19 | 1.31 | 0.88 |
| Rockies-UT | 83 | 1.35 | 1.31 | 1.44 | 0.97 |
| Rockies-WY | 30 | 1.15 | 1.14 | 1.25 | 0.85 |
| Sierra | 28 | 1.21 | 1.18 | 1.29 | 0.87 |
