ALTER TABLE fulfilment_nodes ADD COLUMN fulfilment_enabled boolean NOT NULL DEFAULT true;
CREATE TABLE orders (
  id uuid PRIMARY KEY,
  reservation_id uuid NOT NULL UNIQUE REFERENCES reservations(id),
  operation text NOT NULL DEFAULT 'checkout' CHECK (operation='checkout'),
  idempotency_key text NOT NULL,
  state text NOT NULL CHECK (state IN ('PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID','REFUND_PENDING','CONFIRMED','PAYMENT_DECLINED','PAYMENT_FAILED','REFUNDED')),
  charge_id uuid NOT NULL UNIQUE,
  refund_id uuid UNIQUE,
  amount bigint NOT NULL CHECK (amount>0),
  currency text NOT NULL DEFAULT 'USD',
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_until timestamptz,
  claim_token uuid,
  claimed_by text,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  last_reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(operation,idempotency_key),
  FOREIGN KEY(operation,idempotency_key) REFERENCES idempotency_records(operation,key),
  CHECK ((claim_token IS NULL) = (lease_until IS NULL)),
  CHECK (state NOT IN ('REFUND_PENDING','REFUNDED') OR refund_id IS NOT NULL)
);
CREATE INDEX orders_due ON orders(due_at) WHERE state IN ('PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID','REFUND_PENDING');
CREATE TABLE shipment_lines (
  order_id uuid REFERENCES orders(id),
  node_id text COLLATE "C",
  sku_id text COLLATE "C",
  quantity integer NOT NULL CHECK (quantity>0),
  PRIMARY KEY(order_id,node_id,sku_id),
  FOREIGN KEY(node_id,sku_id) REFERENCES inventory(node_id,sku_id)
);
CREATE TABLE order_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  replica text NOT NULL,
  from_state text,
  to_state text NOT NULL,
  reason text NOT NULL,
  claim_token uuid,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
