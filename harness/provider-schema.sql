CREATE SCHEMA IF NOT EXISTS mock_provider;
CREATE TABLE IF NOT EXISTS mock_provider.charges (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE,
  reservation_id uuid NOT NULL,
  amount bigint NOT NULL CHECK (amount>0),
  currency text NOT NULL,
  outcome text NOT NULL CHECK(outcome IN ('APPROVED','DECLINED','NO_CHARGE')),
  ambiguous boolean NOT NULL,
  submissions integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS mock_provider.charge_effects (
  charge_id uuid PRIMARY KEY REFERENCES mock_provider.charges(id),
  order_id uuid NOT NULL UNIQUE,
  amount bigint NOT NULL CHECK(amount>0)
);
CREATE TABLE IF NOT EXISTS mock_provider.refunds (
  id uuid PRIMARY KEY,
  charge_id uuid NOT NULL UNIQUE REFERENCES mock_provider.charge_effects(charge_id),
  amount bigint NOT NULL CHECK(amount>0),
  submissions integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
