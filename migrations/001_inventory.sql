CREATE TABLE fulfilment_nodes (
  id text COLLATE "C" PRIMARY KEY
);
CREATE TABLE skus (
  id text COLLATE "C" PRIMARY KEY
);
CREATE TABLE inventory (
  node_id text COLLATE "C" REFERENCES fulfilment_nodes(id),
  sku_id text COLLATE "C" REFERENCES skus(id),
  initial integer NOT NULL CHECK (initial >= 0),
  available integer NOT NULL CHECK (available >= 0),
  reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  sold integer NOT NULL DEFAULT 0 CHECK (sold >= 0),
  safety_stock integer NOT NULL DEFAULT 0 CHECK (safety_stock >= 0),
  PRIMARY KEY (node_id, sku_id),
  CHECK (available >= safety_stock),
  CHECK (sold::bigint + reserved + available = initial)
);
CREATE TABLE idempotency_records (
  operation text NOT NULL,
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  fingerprint text NOT NULL,
  status integer,
  body jsonb,
  PRIMARY KEY (operation, key),
  CHECK ((status IS NULL AND body IS NULL) OR
         (status IN (201, 409) AND body IS NOT NULL))
);
CREATE TABLE reservations (
  id uuid PRIMARY KEY,
  operation text NOT NULL DEFAULT 'reservations' CHECK (operation = 'reservations'),
  idempotency_key text NOT NULL,
  state text NOT NULL CHECK (state IN ('HELD','CHECKOUT_PENDING','EXPIRED','RELEASED','CONSUMED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '5 minutes'),
  UNIQUE (operation, idempotency_key),
  FOREIGN KEY (operation, idempotency_key) REFERENCES idempotency_records(operation, key)
);
CREATE INDEX reservations_expiry ON reservations (expires_at, id) WHERE state = 'HELD';
CREATE TABLE reservation_lines (
  reservation_id uuid REFERENCES reservations(id),
  node_id text COLLATE "C",
  sku_id text COLLATE "C",
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (reservation_id, node_id, sku_id),
  FOREIGN KEY (node_id, sku_id) REFERENCES inventory(node_id, sku_id)
);
