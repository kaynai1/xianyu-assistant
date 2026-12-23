ALTER TABLE accounts.account_proxy_configs
  ADD COLUMN IF NOT EXISTS exit_node_ip text,
  ADD COLUMN IF NOT EXISTS exit_node_name text;

ALTER TABLE accounts.account_proxy_configs
  DROP CONSTRAINT IF EXISTS account_proxy_configs_mode_check;

ALTER TABLE accounts.account_proxy_configs
  DROP CONSTRAINT IF EXISTS account_proxy_configs_check;

ALTER TABLE accounts.account_proxy_configs
  ADD CONSTRAINT account_proxy_configs_mode_check
  CHECK (mode IN ('direct', 'proxy', 'tailscale_exit_node'));

ALTER TABLE accounts.account_proxy_configs
  ADD CONSTRAINT account_proxy_configs_check
  CHECK (
    (mode = 'direct')
    OR (mode = 'proxy' AND protocol IS NOT NULL AND host IS NOT NULL AND length(btrim(host)) > 0 AND port IS NOT NULL)
    OR (mode = 'tailscale_exit_node' AND exit_node_ip IS NOT NULL AND length(btrim(exit_node_ip)) > 0)
  );

CREATE INDEX IF NOT EXISTS account_proxy_configs_exit_node_idx
  ON accounts.account_proxy_configs (mode, lower(exit_node_ip))
  WHERE mode = 'tailscale_exit_node';
