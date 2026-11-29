# ProPresenter module

A Rack Control Surface module for ProPresenter 7; see README.md. Built like the other module repos
(rcs-EventMaster, rcs-PixelHue): SDK linked from a rack-control-surface checkout, signed releases on every
merge to master (the default branch).

## Working agreement

Features go on a branch and a pull request. Zac reviews, then merges. Title PRs `feat: ...` for features and
`fix: ...` for fixes; the title decides the version bump.

## Real ProPresenter computers

ProPresenter on a show is live equipment. Reading from it is fine. **Ask Zac before sending any command to a
real ProPresenter** (any `trigger`, `clear`, stage message PUT or DELETE, timer start, stop, reset or PUT,
macro or look). Develop against the simulator (`src/sim`, `npm run sim`).

ProPresenter is the source of truth: config and state hold only the module's own settings; start, restore and
reconnect only read; commands go out only on an operator action with Allow controls on. NEXT and PREVIOUS act on
one press (Zac's decision); every other key arms first.
