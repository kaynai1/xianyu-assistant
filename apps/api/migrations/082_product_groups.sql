-- Same-product groups across accounts (used to match the same listing on other accounts
-- when syncing edits / republishing, instead of relying only on title matching).
CREATE TABLE IF NOT EXISTS products.product_groups (
  id uuid PRIMARY KEY,
  admin_id uuid NOT NULL,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS products.product_group_items (
  group_id uuid NOT NULL REFERENCES products.product_groups(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES products.products(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, product_id)
);

CREATE INDEX IF NOT EXISTS product_group_items_product_idx ON products.product_group_items(product_id);
CREATE INDEX IF NOT EXISTS product_group_items_group_idx ON products.product_group_items(group_id);
