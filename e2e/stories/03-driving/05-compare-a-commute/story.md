# Compare a drive with the others on its route

**Category** Driving
**Persona** Owner wondering whether this morning's commute was a good one
**Spec** [`compare-a-commute.spec.ts`](compare-a-commute.spec.ts)

## Why it matters

One drive's figures mean little alone: 17 kWh/100 km is good on a motorway in
winter and poor on a town run in summer. The fair yardstick is the same trip
driven before. A drive's page ends with the car's other drives from the same
start to the same destination — by geo-fence where the drive has one, else
within 250 m — with this drive's figures beside their average, how far apart
they are, and where this one ranks. The drives themselves are a click away, to
read down by eye; they are fetched only when asked for.

## Preconditions

- Ten weeks of weekday commutes between the Home and Office geo-fences are in
  the seeded history.

## Steps

| # | Step | Expected |
|---|------|----------|
| 1 | Open the latest commute from the list | The drive's page, from Home to Office or back |
| 2 | Scroll to Same route | How many other drives went between the same two geo-fences, and this drive's figures beside their average |
| 3 | Show the drives on this route | The commutes in a table, newest first, this drive marked |

## Screens

`screens/desktop`, `screens/mobile` — one numbered PNG per step above.
`video/` — the whole flow as a screencast.
