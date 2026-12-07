# pow.markets — Design Brief v1

> The source of truth for the look, feel and words of the app. `frontend-dev` reads this before any UI work.
> Approved direction: **a snowboard app for powder chasers, not a crypto or finance app.** Users see dollars and simple YES/NO bets on storms, never tokens.

## 1. The idea in one line
**Bet on the storm, not the stock market.** A rider sees a storm coming, bets YES or NO on a resort ("35 cm by Friday?"), and watches the snow stake fill up.

## 2. Mood ("Storm Desk", an internal name that users never see)
The night before a storm, at a forecaster's desk run by riders. It's dark and calm, and the data glows like fresh snow under headlights. It's cinematic for the big moments, the way a Travis Rice film is, and dry and insider-y for everyday copy, the way Burton's glossary is.

Alternatives to keep in the drawer:
- **Zine / Sticker Pack:** off-white newsprint, risograph accents, hand-drawn arrows. CAPiTA and Lib Tech energy. Could be a later "season pass" theme.
- **Alpine Topo:** light glacier tones and topo lines, the Jones and Arbor calm. A natural light mode.

## 3. Colour
| Role | Name | Hex |
|---|---|---|
| Background | Night storm | `#0E1726` |
| Surface / cards | Slate | `#1C2A3D` |
| Text, snow fill | Fresh snow | `#F4F7FB` |
| **YES / "it hits"** | Glacier ice | `#7FD3F7` |
| **NO / "it misses"** | Alpenglow | `#FF7A59` |
| Live / "it's dumping" | Lift-ticket yellow | `#E8FF3A` |
| Muted text | Fog | `#8A9BB0` |

Rules:
- **Never use finance red/green.** YES is ice and NO is alpenglow.
- Use yellow sparingly: live states and alerts only.
- Light mode, if we add it, follows the Alpine Topo palette.

## 4. Type (free Google Fonts)
- **Headlines:** Anton (or Bebas Neue / Archivo Black), heavy condensed uppercase like snowboard top-sheet graphics.
- **UI and body:** Inter, a clean Helvetica-style sans in Burton's direction.
- **Numbers, snow totals and odds:** JetBrains Mono, for a snow-stake and forecast-readout feel.
- **Optional accent:** Permanent Marker for one hand-written sticker note per screen, at most.

## 5. Imagery and icons
- Real powder: white room, slashes, rooster tails, POV face shots, film grain, lo-fi webcam and stake-cam stills.
- Thick-stroke line icons, plus custom glyphs: snowflake, snow stake, chairlift, storm cloud, split mountain.
- **Never:** stock families on groomers, resort-brochure drone shots, crypto gradients, neon purple, rocket or moon emoji.

## 6. Money UX: dollars, not tokens
- Show the balance as **$124.50**. Never show "powUSD", "USDC", "YES token", "LP token", "mint" or "vault".
- A bet reads: "**YES**, 35 cm or more · 47 shares · worth $19.80 now · pays **$47** if YES."
- Show prices in **cents**: "YES 42¢". Each share pays $1 if right and $0 if wrong.
- Buying: "Spend **$20** → win **$47.60** if Cervinia gets 35 cm." Always show the price impact, the fee and the minimum you get, in plain words.
- Pool providers: "Back the pool · earning fees", with a running P&L.
- Behind the scenes, the app auto-merges YES+NO pairs and handles slippage guards. Fees are paid by our server: users never need SOL.
- Login with email or Google (an embedded wallet); Phantom is optional. On devnet, a "Get $100 test funds" button.

## 7. Core screens and patterns
1. **Storm feed (home):** the storms rolling in right now, one card per region (Alps, Japan, Rockies, Andes…). Each card shows the resort, the question ("35 cm by Fri?"), YES price, time left and a mini snow stake.
2. **Market page:**
   - **Snow stake hero:** a vertical cm ruler with the target line (e.g. 35 cm). Reported snow fills up from the bottom, and a translucent band shows the forecast range (min, blend, max). Odds sit beside it.
   - **Model spaghetti chart (OpenSnow style):** one thin line per model (ECMWF, GFS, ICON, GEM), cumulative cm over time, a target line and a deadline marker, plus a chip like "31 of 51 forecasts clear the line".
   - **Day-part strip (Snow-Forecast style):** AM, PM and night cm plus freezing level, so riders can sanity-check the rain line.
   - **Resort header (OnTheSnow style):** last 24 h and 5-day totals, base depth, updated time, and **"Settles from: [named source]"**, always visible.
   - **Honesty chip:** "Forecast moved −18 cm since yesterday." Show volatility openly; it's the #1 complaint about snow apps.
   - Buy YES / Buy NO, and Sell.
3. **My bets:** open bets, settled bets, Claim button, season P&L.
4. **Alerts:** "Tell me when a market opens in Japan" or "when my bet is about to settle".
5. **Season recap (Slopes style):** "Your storm-chasing season": bets made, win rate, biggest powder day you got right, and a leaderboard with friends.

## 8. Voice
**Rule #1: buttons, labels and numbers are plain and obvious. The snowboard flavour lives only in messages around them** (confirmations, wins, losses, empty states, alerts). No one should have to decode a button.

Plain labels (always):
- Buttons: **YES · 35 cm or more · 42¢** and **NO · less than 35 cm · 58¢**, then **Sell**, **Claim $47.60** and **Add money**.
- Tabs: **Markets**, **My bets**, **Alerts**.
- A bet reads: "**YES**, Cervinia gets 35 cm by Fri · you paid $20 · pays **$47.60** if YES."

Dry, insider and a little self-mocking. Use slang lightly: one powder word per screen beats five.

| Context | String |
|---|---|
| Confirm | Bet placed. Now go wax your board. |
| Win | **You won $47.60. It dumped.** See you at first chair. |
| Loss | **You lost $20. Only 28 of 35 cm fell.** The mountain doesn't care. Next storm's coming. |
| Empty | No bets yet. Bluebird in here. |
| Storm alert | Niseko's lighting up: models say 40–70 cm by Fri. Market's open. |
| Models disagree | Models are arguing. GFS says 60, Euro says 25. |
| Closed | Lifts closed on this one. Settled at 37 cm from [source]. |
| Onboarding | Bet on the storm, not the stock market. |

- **Feels authentic:** pow, freshies, first chair, dawn patrol, white room, blower, storm cycle, "it's dumping", refresh.
- **Banned:** shred the gnar, epic (as filler), brah, "send it" on a payment button, to the moon.

## 9. Avoid
- Candlesticks, order books and red/green tickers.
- Crypto words and wallet-first onboarding.
- Fake precision (no 34.7 cm forecasts).
- Hiding which source settles a market.

## Sources
- Burton identity: https://www.burton.com/en-us/blogs/the-burton-blog/a-look-inside-burtons-new-brand-identity
- Burton terms: https://www.burton.com/blogs/the-burton-blog/snowboarding-terms
- Red Bull ski terms: https://www.redbull.com/us-en/ski-terms-dictionary-guide
- CAPiTA: https://www.fieldmag.com/articles/capita-snowboards-15-years-14-minutes
- Lib Tech: https://www.lib-tech.com/
- Jones: https://www.jonessnowboards.com/
- OpenSnow forecast range: https://support.opensnow.com/faq/how-to-read-the-forecast-range-data
- OpenSnow reviews: https://apps.apple.com/us/app/opensnow/id780890907
- Snow-Forecast table: https://www.snow-forecast.com/resorts/Whistler-Blackcomb/6day/mid
- OnTheSnow report: https://www.onthesnow.com/colorado/vail/skireport
- Slopes: https://apps.apple.com/us/app/slopes-ski-snowboard/id643351983
- "Shred the gnar" as cringe: https://bendbulletin.com/?p=714094

Fonts and hex values are our recommendations; the brands publish none of these.
