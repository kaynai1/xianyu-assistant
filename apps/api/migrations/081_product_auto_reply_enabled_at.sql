ALTER TABLE products.products
  ADD COLUMN IF NOT EXISTS auto_reply_enabled_at timestamptz;

COMMENT ON COLUMN products.products.auto_reply_enabled_at IS
  'Server time when this product auto-reply switch last transitioned to enabled. Messages before this time are not admitted.';
