-- Staging safety: expiry indexes and account/editorial query indexes.
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at,revoked_at);
CREATE INDEX IF NOT EXISTS idx_auth_rate_window ON auth_rate_limits(window_started_at);
CREATE INDEX IF NOT EXISTS idx_lore_creator ON lore_entries(created_by,updated_at);
