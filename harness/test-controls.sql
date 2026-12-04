-- Created only by the provider in an explicitly guarded test database.
CREATE TABLE IF NOT EXISTS mock_provider.test_controls (
  reservation_id uuid PRIMARY KEY,
  mode text NOT NULL DEFAULT 'approve' CHECK(mode IN ('approve','decline','timeout_charge','timeout_no_charge')),
  pending boolean NOT NULL DEFAULT false,
  missing boolean NOT NULL DEFAULT false,
  lookup_errors integer NOT NULL DEFAULT 0,
  lose_refund_response boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS mock_provider.worker_gates (
  reservation_id uuid PRIMARY KEY,
  reached boolean NOT NULL DEFAULT false,
  replica text,
  blocked boolean NOT NULL DEFAULT true,
  reached_at timestamptz,
  claim_token uuid
);
