PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
 id TEXT PRIMARY KEY, email TEXT NOT NULL COLLATE NOCASE UNIQUE, display_name TEXT,
 account_status TEXT NOT NULL DEFAULT 'active' CHECK(account_status IN ('active','suspended','pending_deletion')),
 email_verified_at TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS user_credentials (
 user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 password_hash TEXT NOT NULL, password_updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS roles (
 id TEXT PRIMARY KEY, role_key TEXT NOT NULL UNIQUE CHECK(role_key IN ('reader','author','master')), description TEXT NOT NULL
);
INSERT OR IGNORE INTO roles(id,role_key,description) VALUES
 ('role_reader','reader','Default registered reader'),
 ('role_author','author','Manually granted editorial access'),
 ('role_master','master','Manually granted system administration access');
CREATE TABLE IF NOT EXISTS user_roles (
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, role_id TEXT NOT NULL REFERENCES roles(id),
 granted_by TEXT REFERENCES users(id), granted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id,role_id)
);
CREATE TABLE IF NOT EXISTS sessions (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 token_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 expires_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT, user_agent TEXT, ip_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_active ON sessions(user_id,revoked_at,expires_at);

CREATE TABLE IF NOT EXISTS lore_entries (
 id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, entry_type TEXT NOT NULL, title TEXT NOT NULL,
 summary TEXT, body_markdown TEXT NOT NULL DEFAULT '',
 canon_status TEXT NOT NULL DEFAULT 'draft' CHECK(canon_status IN ('canon','draft','hypothesis','legend','open_question')),
 visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('private','unlisted','public')),
 created_by TEXT REFERENCES users(id), updated_by TEXT REFERENCES users(id), published_at TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_lore_public_type ON lore_entries(visibility,canon_status,entry_type,updated_at);
CREATE INDEX IF NOT EXISTS idx_lore_updated ON lore_entries(updated_at);
CREATE TABLE IF NOT EXISTS entry_relations (
 id TEXT PRIMARY KEY, from_entry_id TEXT NOT NULL REFERENCES lore_entries(id) ON DELETE CASCADE,
 to_entry_id TEXT NOT NULL REFERENCES lore_entries(id) ON DELETE CASCADE, relation_type TEXT NOT NULL,
 description TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(from_entry_id,to_entry_id,relation_type), CHECK(from_entry_id <> to_entry_id)
);
CREATE INDEX IF NOT EXISTS idx_relations_from ON entry_relations(from_entry_id);
CREATE INDEX IF NOT EXISTS idx_relations_to ON entry_relations(to_entry_id);
CREATE TABLE IF NOT EXISTS entry_sources (
 id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES lore_entries(id) ON DELETE CASCADE,
 source_type TEXT NOT NULL DEFAULT 'author_note', source_label TEXT NOT NULL, source_url TEXT, note TEXT,
 reliability TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_sources_entry ON entry_sources(entry_id);
CREATE TABLE IF NOT EXISTS entry_versions (
 id TEXT PRIMARY KEY, entry_id TEXT NOT NULL REFERENCES lore_entries(id) ON DELETE CASCADE,
 version_number INTEGER NOT NULL, title TEXT NOT NULL, summary TEXT, body_markdown TEXT NOT NULL,
 canon_status TEXT NOT NULL, visibility TEXT NOT NULL, changed_by TEXT REFERENCES users(id), change_note TEXT,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(entry_id,version_number)
);
CREATE INDEX IF NOT EXISTS idx_versions_entry ON entry_versions(entry_id,version_number DESC);
CREATE TABLE IF NOT EXISTS media_assets (
 id TEXT PRIMARY KEY, entry_id TEXT REFERENCES lore_entries(id) ON DELETE SET NULL,
 media_type TEXT NOT NULL CHECK(media_type IN ('image','map','diagram','audio','document','other')),
 storage_key TEXT NOT NULL UNIQUE, filename TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER,
 alt_text TEXT, caption TEXT, uploaded_by TEXT REFERENCES users(id), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS tags (id TEXT PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, slug TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS entry_tags (
 entry_id TEXT NOT NULL REFERENCES lore_entries(id) ON DELETE CASCADE,
 tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE, PRIMARY KEY(entry_id,tag_id)
);
CREATE TABLE IF NOT EXISTS reading_progress (
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, entry_id TEXT NOT NULL REFERENCES lore_entries(id) ON DELETE CASCADE,
 progress REAL NOT NULL DEFAULT 0 CHECK(progress >= 0 AND progress <= 1), last_position TEXT,
 completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1)), updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(user_id,entry_id)
);
CREATE INDEX IF NOT EXISTS idx_progress_user_updated ON reading_progress(user_id,updated_at DESC);
CREATE TABLE IF NOT EXISTS reading_history (
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, entry_id TEXT NOT NULL REFERENCES lore_entries(id) ON DELETE CASCADE,
 last_opened_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, open_count INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(user_id,entry_id)
);
CREATE INDEX IF NOT EXISTS idx_history_recent ON reading_history(user_id,last_opened_at DESC);
CREATE TABLE IF NOT EXISTS favorites (
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, entry_id TEXT NOT NULL REFERENCES lore_entries(id) ON DELETE CASCADE,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id,entry_id)
);
CREATE TABLE IF NOT EXISTS user_preferences (
 user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, theme TEXT NOT NULL DEFAULT 'dark',
 font_size INTEGER NOT NULL DEFAULT 100 CHECK(font_size BETWEEN 75 AND 200), reading_comfort TEXT NOT NULL DEFAULT 'standard',
 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS user_notes (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 entry_id TEXT NOT NULL REFERENCES lore_entries(id) ON DELETE CASCADE, note_markdown TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_notes_user_entry ON user_notes(user_id,entry_id);
CREATE TABLE IF NOT EXISTS user_collections (
 id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(user_id,name)
);
CREATE TABLE IF NOT EXISTS collection_entries (
 collection_id TEXT NOT NULL REFERENCES user_collections(id) ON DELETE CASCADE,
 entry_id TEXT NOT NULL REFERENCES lore_entries(id) ON DELETE CASCADE, added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(collection_id,entry_id)
);
CREATE TABLE IF NOT EXISTS audit_log (
 id TEXT PRIMARY KEY, actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL, action TEXT NOT NULL,
 target_type TEXT, target_id TEXT, details_json TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_audit_actor_time ON audit_log(actor_user_id,created_at DESC);
