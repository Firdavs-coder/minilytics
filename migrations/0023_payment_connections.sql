-- Payment providers connected with an API key (Stripe, RevenueCat, Polar, PayPal). Minilytics reads payments and
-- subscription metrics with it on a schedule, next to (or instead of) the webhooks.
CREATE TABLE payment_connections (
  site_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  -- The key (and any other credentials) as JSON, encrypted with AES-GCM under a key derived from SESSION_SECRET.
  credentials TEXT NOT NULL,
  -- Shown in settings: the account, project or organization the key belongs to.
  account TEXT,
  created_at INTEGER NOT NULL,
  -- Where the running sync pass is (provider-specific JSON); null between passes.
  sync_cursor TEXT,
  -- Start of the next incremental pass. 0 = the first, full import has not finished yet.
  synced_until INTEGER NOT NULL DEFAULT 0,
  synced_at INTEGER,
  last_error TEXT,
  -- Latest subscription snapshot (MRR, active subscriptions, trials...) as JSON.
  metrics TEXT,
  -- RevenueCat only: the Authorization header value its webhook must send.
  webhook_token TEXT,
  PRIMARY KEY (site_id, provider)
);
