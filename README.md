# Urban Signal Eval

A deterministic traffic-signal control benchmark in TypeScript, paired with a browser 3D console and replay viewer.

Controllers coordinate 12 to 16 signalized intersections over a 28-minute peak (1,680 s) with cars, buses (30 to 54 riders), ambulances (weight 80), intermittent sensor dropouts, and mid-episode lane or exit closures. Travel time is measured from requested departure, including vehicles still queued outside the map.

![Street view of a bus and ambulance approaching a lane closure](docs/images/tmc-street.png)

## Leaderboard

Eval 3.2 scores over 18 held-out district pairs (36 SUMO episodes: 18 ordinary, 18 disrupted). `0.0` matches fixed 30s/15s timers; `100.0` is the free-flow lower bound.

| Rank | Model | Effort | Score | 95% CI | Notes |
| --- | --- | --- | ---: | --- | --- |
| 1 | Gemini Neon | `high` | 40.7 | `[36.7, 44.4]` | 4/4 contracts |
| 2 | Gemini Neon | `medium` | 39.8 | `[36.5, 42.9]` | 4/4 contracts |
| 3 | Gemini Helium | `high` | 32.4 | `[27.2, 36.9]` | 4/4 contracts |
| 4 | GPT-6 Luna | `high` | 28.6 | `[21.3, 34.2]` | 4/4 contracts |
| 5 | Gemini Hydrogen | `medium` | 24.8 | `[19.3, 29.7]` | 4/4 contracts |
| 6 | GPT-5.6 Luna | `medium` | 0.0 | `[0.0, 0.0]` | 4/4 contracts, slower than fixed |

All models ran autonomously on clean clones of this repository with no access to held-out districts.

## Try it in the browser

Requires [Node.js 22+](https://nodejs.org/) and a WebGL2 browser (no Python or SUMO install).

```sh
git clone https://github.com/irfanalimd/urban-signal-eval.git
cd urban-signal-eval
npm run play
```

Open the local URL printed in your terminal (default `http://127.0.0.1:8765/`). At six checkpoints you can bias signal axes toward busy bus or ambulance corridors, gate inflow to congested blocks, replay the last 20 seconds at street level, then compare your finished shift against the automatic controller or rewind any decision to retry across West Market, Civic Square, and East Bank.

![3D operator console showing a lane restriction and incoming ambulance](docs/images/tmc-console-1280x800.png)

## Write a controller

Implement the five TypeScript modules in `src/` (`telemetry.ts`, `transit.ts`, `topology.ts`, `safety.ts`, `policy.ts`). See [PROMPT.md](PROMPT.md) and [TASK.txt](TASK.txt) for the wire protocol and module contracts.

```sh
npm ci --ignore-scripts
npm run sim          # local JS score (0-100) on 3 public districts + saves .trpl replays
npm run watch        # compare your controller vs fixed timers side-by-side in 3D
npm run conformance  # verify the four M1-M4 contracts (fails on starter stubs)
npm run submit       # package submission.json for official grading
```

To run a coding agent on a clean clone, give it:

> Read `PROMPT.md` and `TASK.txt`, implement `src/`, pass `npm run lint`, `npm test`, `npm run conformance`, and `npm run rehearse`, then run `npm run submit`.

![Split-screen Replay Lab comparing two controllers on the same evening](docs/images/replay-lab-split.png)

![Dusk street view of traffic, a bus, and a stalled truck blocking lane 0](docs/images/replay-lab-dusk-street.png)

## Scoring

- Person weights: car = 1, bus = 30 to 54, ambulance = 80.
- Episode cost `C` is `0.8 * mean + 0.2 * slowest_decile_mean` of person-weighted trip time from requested departure. Trips unfinished at 1,680 s are charged `(1680 - depart) + 480 s`.
- Delay score is `max(0, 100 * (1 - geomD))`, where `d = max(1e-6, C - C_free) / (C_fixed - C_free)` is averaged geometrically across paired ordinary/disrupted episodes and strata. Official leaderboard scores multiply delay points by the M1-M4 contract pass fraction (and `0.5` if unfinished demand triggers the service flag).
- `npm run sim` runs an unofficial local JS simulator on 3 public districts so you can iterate quickly; official grading runs SUMO on 18 held-out districts in a separate private repository.

## Roadmap

- [ ] Hosted submission intake for `submission.json` with automated leaderboard updates.
- [ ] Optional Docker image bundling the 6 public SUMO practice pairs for local SUMO practice runs.

---

Specs and tooling: [PROMPT.md](PROMPT.md) · [TASK.txt](TASK.txt) · [src/types.ts](src/types.ts) · [docs/VISUAL_SPEC.md](docs/VISUAL_SPEC.md) · [orchestrator/](orchestrator/)
