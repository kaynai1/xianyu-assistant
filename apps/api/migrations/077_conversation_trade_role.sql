ALTER TABLE messages.conversations
  ADD COLUMN IF NOT EXISTS trade_role text NOT NULL DEFAULT 'unknown' CHECK (trade_role IN ('seller', 'buyer', 'unknown')),
  ADD COLUMN IF NOT EXISTS trade_role_source text,
  ADD COLUMN IF NOT EXISTS trade_role_item_ref text,
  ADD COLUMN IF NOT EXISTS item_seller_ref text,
  ADD COLUMN IF NOT EXISTS trade_role_verified_at timestamptz;

CREATE INDEX IF NOT EXISTS conversations_account_trade_role_idx
  ON messages.conversations (account_id, trade_role, updated_at DESC);
