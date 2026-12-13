-- Payment connections by API key were removed (the code and migration 0023_payment_connections.sql were reverted).
-- Drop the table it created; IF EXISTS so this also runs on databases where 0023 was never applied.
DROP TABLE IF EXISTS payment_connections;
