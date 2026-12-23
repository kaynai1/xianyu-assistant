CREATE TABLE IF NOT EXISTS accounts.account_proxy_configs (
  account_id uuid PRIMARY KEY REFERENCES accounts.accounts(id) ON DELETE RESTRICT,
  mode text NOT NULL DEFAULT 'direct' CHECK (mode IN ('direct', 'proxy')),
  protocol text CHECK (protocol IS NULL OR protocol IN ('socks5h', 'http', 'https')),
  host text,
  port integer CHECK (port IS NULL OR (port >= 1 AND port <= 65535)),
  username text,
  password_ciphertext text,
  password_fingerprint text,
  fail_closed boolean NOT NULL DEFAULT true,
  config_version integer NOT NULL DEFAULT 1 CHECK (config_version >= 1),
  last_check_status text CHECK (last_check_status IS NULL OR last_check_status IN ('ok', 'failed')),
  last_exit_ip text,
  last_latency_ms integer CHECK (last_latency_ms IS NULL OR last_latency_ms >= 0),
  last_checked_at timestamptz,
  last_error_code text,
  last_error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (mode = 'direct')
    OR (mode = 'proxy' AND protocol IS NOT NULL AND host IS NOT NULL AND length(btrim(host)) > 0 AND port IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS account_proxy_configs_endpoint_idx
  ON accounts.account_proxy_configs (mode, lower(host), port)
  WHERE mode = 'proxy';
