/**
 * Postgres is the source of truth. The rules that must never break (one rider per order, rider load
 * within capacity, no unpaid order in the kitchen) are constraints here, not just application checks.
 */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id           uuid PRIMARY KEY REFERENCES users(id),
  name         text NOT NULL,
  lat          double precision NOT NULL,
  lng          double precision NOT NULL,
  prep_minutes int NOT NULL DEFAULT 15
);

CREATE TABLE IF NOT EXISTS menu_items (
  id            uuid PRIMARY KEY,
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  name          text NOT NULL,
  price_paise   int NOT NULL CHECK (price_paise >= 0)
);
CREATE INDEX IF NOT EXISTS menu_items_restaurant ON menu_items(restaurant_id);

-- load = accepted, undelivered orders + offers waiting for an answer.
CREATE TABLE IF NOT EXISTS riders (
  id        uuid PRIMARY KEY REFERENCES users(id),
  capacity  int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  load      int NOT NULL DEFAULT 0,
  last_lat  double precision,
  last_lng  double precision,
  last_seen timestamptz,
  CONSTRAINT rider_load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY,
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES restaurants(id),
  rider_id        uuid REFERENCES riders(id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING'
                  CHECK (payment_status IN ('PENDING','FAILED','PAID','REFUND_PENDING')),
  items           jsonb NOT NULL,
  total_paise     int NOT NULL CHECK (total_paise >= 0),
  notes           text,
  pickup_lat      double precision NOT NULL,
  pickup_lng      double precision NOT NULL,
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  drop_address    text,
  prep_minutes    int NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  placed_at       timestamptz NOT NULL DEFAULT now(),
  promised_at     timestamptz NOT NULL,
  paid_at         timestamptz,
  accepted_at     timestamptz,
  confirmed_at    timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  cancel_reason   text,
  batch_id        uuid,
  dispatch_state  text NOT NULL DEFAULT 'IDLE'
                  CHECK (dispatch_state IN ('IDLE','SEARCHING','OFFERED','ASSIGNED','ESCALATED')),
  dispatch_tries  int NOT NULL DEFAULT 0,
  next_dispatch_at timestamptz,
  CONSTRAINT one_order_per_idempotency_key UNIQUE (customer_id, idempotency_key),
  CONSTRAINT kitchen_only_after_payment CHECK (status IN ('PLACED','CANCELLED') OR payment_status = 'PAID'),
  CONSTRAINT carried_orders_have_a_rider CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS orders_customer   ON orders(customer_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant ON orders(restaurant_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_live ON orders(rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_waiting    ON orders(next_dispatch_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_live       ON orders(placed_at) WHERE status NOT IN ('DELIVERED','CANCELLED');

CREATE TABLE IF NOT EXISTS offers (
  id           uuid PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','ACCEPTED','REJECTED','EXPIRED','WITHDRAWN')),
  distance_m   int NOT NULL,
  payout_paise int NOT NULL,
  surge        real NOT NULL DEFAULT 1,
  batch_with   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  closed_at    timestamptz
);
-- The database itself refuses a second live offer or a second acceptance for an order.
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer_per_order  ON offers(order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer_per_order ON offers(order_id) WHERE status = 'ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers(rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_pending_expiry ON offers(expires_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order ON offers(order_id);

CREATE TABLE IF NOT EXISTS order_events (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id),
  type       text NOT NULL,
  actor_role text NOT NULL,
  actor_id   uuid,
  meta       jsonb,
  at         timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events(order_id, id);

CREATE TABLE IF NOT EXISTS payment_events (
  id           text PRIMARY KEY,
  type         text NOT NULL,
  order_id     uuid NOT NULL REFERENCES orders(id),
  amount_paise int NOT NULL,
  outcome      text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);
`;
