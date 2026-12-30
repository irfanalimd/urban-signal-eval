# Urban signal control

Replace the fixed traffic-light controller with a deterministic TypeScript controller.
Reduce person-weighted journey time across paired ordinary and disrupted evenings.
The same controller must handle unfamiliar junction layouts, intermittent sensors,
buses and ambulances. Every rider counts from requested departure,
including those who have yet to enter the district.

Read [the task contract](TASK.txt) and [the interfaces](src/types.ts). Implement
all five modules in `src/`. Each episode starts fresh. Use only the information
available at each decision. Keep the interfaces, dependencies and launcher intact.
Only the five named TypeScript files enter the official build.

Your target is to eliminate as much excess signal and queue delay as possible
(excess-delay ratio well below 1.000) without excessive unfinished trips.
The fixed starter earns 0.0 points; the free-flow lower bound is 100.0 points.
A failed or nondeterministic submission earns zero. The four module contracts
(`M1–M4`) are verified independently and weight the official score.

Run `npm ci --ignore-scripts` and `npm run test:starter` before editing.
Use `npm test`, `npm run conformance` and `npm run rehearse` as you work.
The initial conformance failures are intentional. If your host provides a practice
endpoint, use `npm run practice -- --pair 0` to see how traffic responds.
Finish by running `npm run submit` and return `submission.json`. Report any
known limitations. Do not include the workspace or a built bundle.
