CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  name text NOT NULL DEFAULT '',
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  user_agent text
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS user_settings (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  secrets text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  label text NOT NULL,
  base_url text,
  api_key_enc text,
  models jsonb NOT NULL DEFAULT '[]'::jsonb,
  default_model text,
  task_models jsonb NOT NULL DEFAULT '{}'::jsonb,
  priority int NOT NULL DEFAULT 100,
  enabled boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'not_tested',
  status_detail text,
  last_tested_at timestamptz,
  rate_limit jsonb NOT NULL DEFAULT '{}'::jsonb,
  cooldown_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS providers_user ON providers(user_id);

CREATE TABLE IF NOT EXISTS usage_events (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id uuid REFERENCES providers(id) ON DELETE SET NULL,
  provider_kind text,
  model text,
  input_tokens int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  ok boolean NOT NULL,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_user ON usage_events(user_id, created_at);
-- Estimated cost (USD) from token counts × list price; used by Budget mode.
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS cost_usd double precision NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  instructions text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS projects_user ON projects(user_id);

CREATE TABLE IF NOT EXISTS chats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  title text NOT NULL DEFAULT 'New chat',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chats_user ON chats(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial,
  chat_id uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user','assistant','tool')),
  content jsonb NOT NULL,
  status text NOT NULL DEFAULT 'complete',
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  search_text text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_id, seq);
CREATE INDEX IF NOT EXISTS messages_search ON messages USING gin (to_tsvector('simple', search_text));

CREATE TABLE IF NOT EXISTS files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  name text NOT NULL,
  mime text NOT NULL,
  size bigint NOT NULL,
  storage_key text NOT NULL,
  source text NOT NULL DEFAULT 'upload',
  text_content text,
  parse_status text NOT NULL DEFAULT 'none',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS files_user ON files(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS files_search ON files USING gin (to_tsvector('simple', coalesce(name,'') || ' ' || coalesce(text_content,'')));

CREATE TABLE IF NOT EXISTS memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS memories_user ON memories(user_id);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  url text NOT NULL,
  category text NOT NULL DEFAULT 'automation',
  headers_enc text,
  permission text NOT NULL DEFAULT 'smart',
  enabled boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'not_tested',
  status_detail text,
  tools jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_tested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mcp_user ON mcp_servers(user_id);
-- Set when a connector was added from the MCP Registry catalog.
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS registry_name text;
-- OAuth sign-in connectors: 'none' (URL / key headers) or 'oauth'. oauth_enc holds the encrypted
-- client registration, tokens and PKCE verifier; the state is stored hashed and is single use.
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS auth_type text NOT NULL DEFAULT 'none';
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS oauth_enc text;
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS oauth_state_hash text;
ALTER TABLE mcp_servers ADD COLUMN IF NOT EXISTS oauth_state_expires timestamptz;
CREATE INDEX IF NOT EXISTS mcp_oauth_state ON mcp_servers(oauth_state_hash) WHERE oauth_state_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_user ON audit_log(user_id, created_at DESC);

-- Billing: the ₹159/month app subscription (Razorpay UPI AutoPay on web/sideloaded APK, Google Play Billing in a Play build).
-- No card/UPI details are ever stored here: only the gateway's subscription id / Play purchase token and its status.
CREATE TABLE IF NOT EXISTS subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider text NOT NULL,                 -- 'razorpay' | 'google_play'
  external_id text NOT NULL,              -- Razorpay subscription id (sub_…) or Play purchase token
  status text NOT NULL DEFAULT 'created', -- created | pending | active | past_due | paused | cancelled | expired
  gateway_status text,
  mode text NOT NULL DEFAULT 'test',      -- 'test' | 'live'
  amount_inr integer NOT NULL DEFAULT 159,
  current_period_end timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  pay_url text,
  last_event_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, external_id)
);
CREATE INDEX IF NOT EXISTS subscriptions_user ON subscriptions(user_id, updated_at DESC);

-- Webhook de-duplication (gateways retry and may deliver the same event twice).
CREATE TABLE IF NOT EXISTS billing_events (
  provider text NOT NULL,
  event_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, event_id)
);

-- Small key/value store for billing (e.g. the Razorpay plan id created on first use, per mode).
CREATE TABLE IF NOT EXISTS billing_kv (
  key text PRIMARY KEY,
  value text NOT NULL
);
