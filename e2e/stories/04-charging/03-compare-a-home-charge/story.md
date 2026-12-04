# Compare a charge with the others at its place

**Category** Charging
**Persona** Owner wondering whether last night's charge at home was a normal one
**Spec** [`compare-a-home-charge.spec.ts`](compare-a-home-charge.spec.ts)

## Why it matters

A session's price, power and size mean most beside the sessions the car had at
the same charger. A charge's page ends with the car's other sessions at the
same place — in the same geo-fence where there is one, else within 250 m — with
this session's figures beside their average, how far apart they are, and where
this one ranks. The sessions themselves are a click away, to read down by eye;
they are fetched only when asked for.

## Preconditions

- Ten weeks of charging in the Home geo-fence are in the seeded history, priced
  by its per-kWh tariff.

## Steps

| # | Step | Expected |
|---|------|----------|
| 1 | Open the latest session at home from the list | The session's page, at Home |
| 2 | Scroll to Same place | How many other sessions were in the same geo-fence, and this session's figures beside their average |
| 3 | Show the sessions here | The sessions in a table, newest first, this session marked |

## Screens

`screens/desktop`, `screens/mobile` — one numbered PNG per step above.
`video/` — the whole flow as a screencast.
