CREATE TABLE IF NOT EXISTS products.auto_polish_config (
  id integer PRIMARY KEY CHECK (id = 1),
  enabled boolean NOT NULL DEFAULT false,
  time_of_day text NOT NULL DEFAULT '09:00',
  account_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_run_date text,
  last_run_at timestamptz,
  last_result jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
