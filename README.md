# Tomato Live

**Live:** https://tomato-live-hw9k.onrender.com (a sleeping free server can take a minute to wake)

Order dispatch and live tracking backend. When food is ready, the nearest free rider gets the offer within a second, no order can go to two riders, and customers watch the rider move with a live ETA.

**Docs:** `/docs` (Swagger UI), `/docs/json` (OpenAPI 3.1) · **Architecture:** [ARCHITECTURE.md](ARCHITECTURE.md)

![The demo page: a pixel game where a tomato on a scooter delivers a real order](docs/page.png)

## Run it

```bash
docker compose up --build        # http://localhost:3000 (live demo page), /docs (API)
```

For development (Node 22+):

```bash
docker compose up -d postgres redis
npm install
EVAL_HOOKS_ENABLED=true npm run dev
npm test                          # real Postgres and Redis, no mocks
npm run simulate -- --orders 300 --riders 100 --seconds 120
npm run check                     # 27 contract checks, also against a live URL with -- --url
```

## Test logins

These work on the live site through `POST /api/auth/login`, which you can call from `/docs`. The password for all four is `tomato-demo-2026`.

| Role | Email | Account id |
|---|---|---|
| Customer | `customer@demo.test` | `00000000-0000-4000-8000-000000000001` |
| Restaurant | `restaurant@demo.test` | `00000000-0000-4000-8000-000000000002` |
| Rider | `rider@demo.test` | `00000000-0000-4000-8000-000000000003` |
| Admin | `admin@demo.test` | `00000000-0000-4000-8000-000000000004` |

Paste the returned token into **Authorize** on `/docs`. The rider is offline until it posts a location; near `12.9716, 77.5946` it is next to the demo restaurant. For many accounts at once, use `POST /api/eval/actors`. The demo logins are shared, hold no real data, and exist only while `EVAL_HOOKS_ENABLED` is on.

## Feature status

| | Feature | Status | Where |
|---|---|---|---|
| M1 | Auth, four roles, validation, one error format | Done | [auth.ts](src/auth.ts), [errors.ts](src/errors.ts) |
| M2 | Order state machine, idempotent creation | Done | [orders.ts](src/orders.ts) |
| M3 | Rider locations in Redis GEO, offline after 60 s | Done | [locations.ts](src/locations.ts) |
| M4 | Nearest-rider dispatch, 30 s offers, safe in parallel | Done | [dispatch.ts](src/dispatch.ts) |
| M5 | Live tracking over SSE with an ETA | Done; the ETA has no traffic data | [tracking.ts](src/tracking.ts) |
| M6 | Signed, idempotent payment webhook | Done; the provider and refunds are mocked | [payments.ts](src/payments.ts) |
| M7 | AI support from tool calls, delay reasons for ops | Done | [support.ts](src/support.ts), [delays.ts](src/delays.ts) |
| G1 | Integration tests for dispatch races | Done | [dispatch.test.ts](tests/dispatch.test.ts) |
| G2 | Simulator for orders and moving riders | Done | [simulate.ts](scripts/simulate.ts) |
| Bonus | Batching, surge-aware assignment, rate limiting | Done | [Bonus features](#bonus-features) |

On the live free server on 27 December 2026, the simulator sent 300 orders to 100 riders in 2 minutes: 300 delivered, no double assignments, no rider over capacity. 9 of about 15,000 calls failed to connect.

## The page

`/` is a small pixel game ([public/](public), plain HTML, CSS and JavaScript, no build step, every sprite drawn in code). Press Start to place a real order, then ride it across town: the scooter's position goes to the API about twice a second, and the status and ETA on screen come back over SSE. Leave the controls alone and it rides itself. Hitting things only costs points, never the order. Further down, five bosses send deliberately bad requests to show how they are refused, and a chat talks to support. It creates its test accounts through the eval hooks, so it needs `EVAL_HOOKS_ENABLED=true`.

## How it fits together

```mermaid
flowchart LR
  C[Customer] -->|orders, support| API
  K[Restaurant] -->|READY| API
  P[Payment provider] -->|signed webhook| API
  R[Rider] -->|ping every 5 s, accept| API
  API[Order API] -->|source of truth| PG[(Postgres)]
  API -->|positions, presence| RD[(Redis GEO)]
  API -->|dispatch job| Q[[BullMQ queue]]
  Q --> W[Dispatch worker]
  W -->|nearest riders| RD
  W -->|reserve slot + offer| PG
  RD -->|pub/sub| T[Tracking gateway]
  T -->|SSE| C
```

One deployable. `ROLE=all` (default) runs everything; `ROLE=api` and `ROLE=worker` split it for scaling.

| Module | Job |
|---|---|
| [orders.ts](src/orders.ts) | State machine, idempotent creation |
| [dispatch.ts](src/dispatch.ts) | Worker, offers, accept, timeout, sweeper, batching |
| [locations.ts](src/locations.ts) | Ping ingestion, nearest-rider search, offline detection |
| [tracking.ts](src/tracking.ts), [geo.ts](src/geo.ts) | SSE gateway, route planning, ETA |
| [payments.ts](src/payments.ts) | Webhook signature, replay protection |
| [support.ts](src/support.ts), [delays.ts](src/delays.ts) | Grounded support answers, delay classification |
| [surge.ts](src/surge.ts), [ratelimit.ts](src/ratelimit.ts) | Surge-aware search, rate limits |
| [schema.ts](src/schema.ts) | Tables and the constraints that back the guarantees |

## Walk through an order

```bash
B=http://localhost:3000
curl -s $B/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":3,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}'

# customer
curl -s $B/api/orders -H "authorization: Bearer $CUSTOMER" -H 'Idempotency-Key: demo-1' -H 'content-type: application/json' \
  -d '{"restaurant_id":"...","items":[{"name":"Masala Dosa","qty":2}],"drop":{"lat":12.98,"lng":77.60}}'
curl -N $B/api/orders/$ORDER/track -H "authorization: Bearer $CUSTOMER"      # live stream

# payment provider: X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
# restaurant
curl -s $B/api/orders/$ORDER/status -H "authorization: Bearer $RESTAURANT" -H 'content-type: application/json' -d '{"status":"READY"}'
# rider
curl -s $B/api/riders/$RIDER/offers -H "authorization: Bearer $RIDER_TOKEN"
curl -s -X POST $B/api/riders/$RIDER/offers/$OFFER/accept -H "authorization: Bearer $RIDER_TOKEN"
```

## Rules worth knowing

**Order states.** PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED.

| To | Who | From |
|---|---|---|
| ACCEPTED | successful payment, or restaurant/admin once paid | PLACED |
| READY | restaurant, admin | ACCEPTED |
| PICKED_UP, DELIVERED | the assigned rider, admin | READY, PICKED_UP |
| CANCELLED | customer | PLACED, ACCEPTED |
| CANCELLED | restaurant, admin | PLACED, ACCEPTED, READY |

Anything else is `409 ILLEGAL_TRANSITION`. A successful payment accepts the order by itself (`AUTO_ACCEPT_ON_PAYMENT=false` leaves that to the restaurant); the restaurant may still post ACCEPTED once to acknowledge it. Cancelling a paid order sets `payment_status` to `REFUND_PENDING`.

**Idempotency.** `Idempotency-Key` is required, per customer. First call 201, repeats 200 with the same order and `Idempotency-Replayed: true`, same key with another body 422.

**Money.** `total` and webhook `amount` are rupees and must match. Menu prices always beat client prices. Items that are not on the menu are only accepted while the eval hooks are on (or with `ALLOW_UNLISTED_ITEMS=true`).

**Webhook.** Forged, unsigned, or more than 5 minutes old: 401. The same event id again: 200 with `duplicate: true` and no effect, because providers retry until they see a 2xx.

**Errors.** Always `{"error": {"code", "message", "details"?, "request_id"}}`.

**Tracking (SSE).** `GET /api/orders/:id/track` with a bearer header, or `?token=` for browsers' `EventSource`. Events are `snapshot`, `status`, `location` and `eta`; each carries the full state:

```json
{"type":"location","order_id":"…","status":"PICKED_UP","rider_id":"…","rider":{"id":"…","lat":12.97,"lng":77.59,"at":"…"},
 "location":{"lat":12.97,"lng":77.59},"eta_seconds":412,"eta_minutes":7,"eta_at":"…","at":"…"}
```

**Support.** `POST /api/support/ask` with `{"question", "order_id"?}`. Facts come only from tool calls that re-check ownership, and are returned in `tool_calls`. A language model looks the order up and phrases the answer, and a checker throws away any status or time the tools did not return. If a model fails, runs out of quota or invents something, the next one is tried; if none is left, templates answer from the same facts. Ops get `GET /api/ops/delays` with every troubled order classified by reason.

### Support models

Four models are tried in this order, across three providers, so one provider's outage or daily limit does not stop support. The order comes from `npm run bench`, which gives each model the same 8 questions through the real prompt, tools and checker: plain ones, a Hindi one, a false claim ("it was already delivered"), and an attempt to make it promise 2 minutes.

| Order | Model | Correct | Median time | Slowest | Tokens/s |
|---|---|---|---|---|---|
| 1 | Qwen 3.8 27B (Groq) | 8/8 | 1.1 s | 1.5 s | 88 |
| 2 | GPT-OSS 120B (Groq) | 8/8 | 1.2 s | 1.4 s | 80 |
| 3 | Nemotron 3.5 Super 120B (NVIDIA) | 8/8 | 1.7 s | 2.1 s | 49 |
| 4 | Qwen 4 35B (OpenRouter) | 8/8 | 2.0 s | 2.8 s | 40 |

One run on 26 December 2026, on free tiers where available. Times cover the whole answer including the lookup, and tokens/s is measured over that time. Set `GROQ_API_KEY`, `NVIDIA_API_KEY` and `OPENROUTER_API_KEY` (any one is enough), optionally `GROQ_API_KEY_2` as a spare for both Groq models, or choose others with `SUPPORT_MODELS=provider:model,...`. With `ANTHROPIC_API_KEY`, Claude is asked first. The customer's question and order facts (no names or phone numbers) go to the provider that answers.

## Bonus features

- **Batching:** a second order from the same kitchen going the same way prefers the rider already heading there. Both share a `batch_id`, `GET /api/riders/:id/route` gives the best stop order, and each customer's ETA accounts for the other stop.
- **Surge-aware assignment:** when waiting orders outnumber free slots nearby, the search radius grows by up to 60% and offers pay up to 2x. See `GET /api/ops/surge?lat=&lng=`.
- **Rate limiting:** Redis-backed, per user or IP, with `X-RateLimit-*` and `Retry-After` headers. Sign-in is limited to 30 a minute.

## Deploy

[render.yaml](render.yaml) describes the web service, Postgres and Redis. In Render choose **New → Blueprint**, pick this repository, and fill in `ADMIN_EMAIL` and `ADMIN_PASSWORD` (the model keys are optional). Any host that runs a Dockerfile works with the variables in [.env.example](.env.example).

Then check the live service, from a clone with `npm install` done:

```bash
npm run check -- --url https://your-app.onrender.com
npm run simulate -- --url https://your-app.onrender.com --orders 300 --riders 100 --seconds 120
```

`EVAL_HOOKS_ENABLED=true` exposes `POST /api/eval/actors`, which hands out tokens to anyone. Turn it off for real use.

Render's free web service sleeps after 15 idle minutes, so open `/health` shortly before a demo.

## AI usage log

This project was built with [Claude Code](https://claude.com/claude-code) (Claude Opus 5.6), directed by Payal Tatawat. Claude wrote the code, tests, page and documentation from the brief and Payal's instructions, and ran the tests and load tests. Commits carry a `Co-Authored-By: Claude` line.

| Date (Dec 2026) | What AI was used for |
|---|---|
| 24 | Design, backend, tests, simulator, Docker image and first docs, from the brief |
| 26 | First demo page, the live contract check, and a benchmark to order the support models from providers Payal chose |
| 26 | The pixel game page, which Payal asked for after looking at several styles |
| 27 | Checks and load test on the live deployment, demo logins, and these documents |

**AI inside the product:** support answers are phrased by the models listed under [Support models](#support-models). They can only use facts returned by tool calls, and a checker discards anything else.
