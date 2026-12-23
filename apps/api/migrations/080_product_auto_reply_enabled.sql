ALTER TABLE products.products
  ADD COLUMN IF NOT EXISTS auto_reply_enabled boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN products.products.auto_reply_enabled IS
  'When false, buyer messages for this product are not admitted to the auto-reply queue.';
