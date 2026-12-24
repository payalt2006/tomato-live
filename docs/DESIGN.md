# Design notes

## How double assignment is prevented

Three layers, each sufficient for its part:

1. **Row locks.** Dispatch, accept, timeout and cancel all start by locking the order row, so for one order they run one at a time.
2. **Slot reservation.** An offer takes a slot when it is *made*, with `UPDATE riders SET load = load + 1 WHERE id = ? AND load < capacity`. Parallel workers queue on that row and re-check the condition, so a rider with capacity 2 can never hold more than 2 offers and orders together. Accepting changes no load; expiry, rejection, cancellation and delivery give the slot back.
3. **Database constraints.** Unique partial indexes allow one PENDING and one ACCEPTED offer per order, and a CHECK keeps `0 <= load <= capacity`. A bug in the code above would produce an error, not a second rider.

**No deadlocks:** every transaction locks order, then offer, then at most one rider. If the best rider turns out to be full, the transaction ends and a new one tries the next rider, so no transaction ever holds two rider locks.

## What happens when a rider accepts after the timeout

They get `409 OFFER_EXPIRED` and the order carries on to the next rider.

The database clock decides, not the timeout job. Accept locks the order and compares `expires_at` with `clock_timestamp()`, which also counts time spent waiting for the lock. If the offer is overdue but the job has not run yet, accept closes the offer itself and re-queues the order. Accept and expiry take the same lock, so exactly one of them wins; `tests/dispatch.test.ts` races them 25 times over.

A rider who let an offer lapse is not asked about that order again for 60 seconds; one who declined is never asked again.

## How location writes scale

- A ping is **one Redis pipeline and no database write**: GEOADD (position), ZADD (last seen), HSET (exact position) and a read of the rider's active orders.
- It is published only if the rider is carrying something, to those orders' channels only.
- Postgres gets the latest position of each moved rider in **one bulk UPDATE every 10 seconds**, whatever the ping rate.
- 10,000 riders pinging every 5 seconds is 2,000 pings a second, or about 10,000 simple Redis commands. The next steps are more API instances (they are stateless), then one GEO key per city.

**Offline detection** has two parts. Every search ignores riders whose last ping is over 60 seconds old, so the rule is exact. A sweep every 5 seconds removes them from the index, by score, so a ping that lands at the same moment keeps the rider online.

## Queue, and what happens when it fails

READY commits first and then queues a BullMQ job, so the HTTP request never searches for riders. The queue is only for speed: `next_dispatch_at` and `expires_at` in Postgres hold the same information, and a sweep each second picks up anything Redis lost or a crash skipped. Handlers can safely run twice.

With no free rider, an order retries every 2 to 6 seconds, and a nearby delivery or a rider coming online wakes the longest-waiting orders at once. After 15 minutes it becomes `ESCALATED` for ops (`POST /api/ops/orders/:id/redispatch`).

## Tracking and ETA

Each API process subscribes to a Redis channel per watched order, computes the ETA once per update and sends it to all watchers, so it works whichever instance the rider pings. It subscribes before it reads the order, so no change is missed in between.

ETA = remaining stops in the best order, at 25 km/h over 1.3 x the straight-line distance, plus a minute per pickup and handover. Before a rider is assigned it uses the kitchen's remaining preparation time and fixed allowances. This is an estimate without traffic data; a routing service would replace `travelSec` in `geo.ts`.

## Support without invented answers

The caller's right to see the order is checked in code before anything is written, so a wrong or foreign id is a 404 or 403, never a guess. Model answers are checked against what the tools returned: a different status, an unknown number of minutes, or no lookup at all discards the answer in favour of a template. The check is made of patterns, so it is a strong filter rather than a proof; the `status` and `eta_minutes` fields beside the answer always come straight from the database.

Delay reasons are rules, not model output: each stage of the timeline is compared with its budget and the one that overran most is named.

## Known limits

- Distances are straight lines times a road factor.
- The payment provider and refunds are mocked: a cancelled paid order stops at `REFUND_PENDING`.
- If a rider goes offline while carrying food, ops see `RIDER_OFFLINE`, but the order is not reassigned automatically.
- JWTs last 24 hours and cannot be revoked early.

## Measured

`npm run simulate`, everything on one laptop, one process, API and worker together. Riders poll for offers once a second, which is most of the assignment time.

| App container | Load | Accept p95 | READY to accepted p50 / p95 | Double assignments | Delivered |
|---|---|---|---|---|---|
| no CPU limit | 300 orders in 45 s, 100 riders | 14 ms | 0.7 s / 1.0 s | 0 | 300/300 |
| 0.5 CPU, 512 MB | 100 orders in 40 s, 100 riders | 9 ms | 0.7 s / 1.0 s | 0 | 100/100 |
| 0.1 CPU, 512 MB (free hosting tier) | 100 orders in 40 s, 100 riders | 1401 ms | 1.4 s / 5.4 s | 0 | 100/100 |

Postgres and Redis were not CPU-limited in these runs. The first row had 2% of offers deliberately ignored by riders; those orders were reassigned after the 30 second timeout.
