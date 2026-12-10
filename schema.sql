CREATE TABLE IF NOT EXISTS music_bands (
    id SERIAL PRIMARY KEY,
    band_id TEXT UNIQUE,
    band TEXT NOT NULL,
    smug_folder TEXT,
    logo_url TEXT,
    region TEXT,
    location TEXT,
    state TEXT,
    country TEXT,
    members TEXT,
    past_members TEXT,
    tags TEXT,
    status TEXT,
    notes TEXT,
    archived_sets INTEGER DEFAULT 0,
    total_sets INTEGER DEFAULT 0,
    gallery_id TEXT,
    album_id TEXT,
    cover_image_url TEXT,
    photo_count INTEGER DEFAULT 0,
    smug_last_synced_at TIMESTAMPTZ,
    smug_sync_status TEXT,
    smug_sync_error TEXT,
    general JSONB DEFAULT '{}'::jsonb,
    personnel JSONB DEFAULT '{}'::jsonb,
    stats JSONB DEFAULT '{}'::jsonb,
    raw_sheet JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE IF EXISTS music_bands
    ADD COLUMN IF NOT EXISTS general JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_bands
    ADD COLUMN IF NOT EXISTS personnel JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_bands
    ADD COLUMN IF NOT EXISTS stats JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_bands
    ADD COLUMN IF NOT EXISTS raw_sheet JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_bands
    ADD COLUMN IF NOT EXISTS gallery_id TEXT;

ALTER TABLE IF EXISTS music_bands
    ADD COLUMN IF NOT EXISTS album_id TEXT;

ALTER TABLE IF EXISTS music_bands
    ADD COLUMN IF NOT EXISTS cover_image_url TEXT;

ALTER TABLE IF EXISTS music_bands
    ADD COLUMN IF NOT EXISTS photo_count INTEGER DEFAULT 0;

ALTER TABLE IF EXISTS music_bands
    ADD COLUMN IF NOT EXISTS smug_last_synced_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS music_bands
    ADD COLUMN IF NOT EXISTS smug_sync_status TEXT;

ALTER TABLE IF EXISTS music_bands
    ADD COLUMN IF NOT EXISTS smug_sync_error TEXT;

CREATE TABLE IF NOT EXISTS music_shows (
    id SERIAL PRIMARY KEY,
    show_id INTEGER UNIQUE NOT NULL,
    name TEXT,
    venue_id TEXT,
    venue TEXT,
    city TEXT,
    state TEXT,
    date TEXT,
    show_date DATE,
    poster TEXT,
    show_url TEXT,
    notes TEXT,
    camera_1 TEXT,
    camera_2 TEXT,
    gallery_id TEXT,
    album_id TEXT,
    cover_image_url TEXT,
    photo_count INTEGER DEFAULT 0,
    smug_last_synced_at TIMESTAMPTZ,
    smug_sync_status TEXT,
    smug_sync_error TEXT,
    smug_albums JSONB DEFAULT '[]'::jsonb,
    bands JSONB DEFAULT '[]'::jsonb,
    stats JSONB DEFAULT '{}'::jsonb,
    raw_sheet JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS show_id INTEGER;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS name TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS venue_id TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS venue TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS city TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS state TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS date TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS show_date DATE;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS poster TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS show_url TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS notes TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS camera_1 TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS camera_2 TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS bands JSONB DEFAULT '[]'::jsonb;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS stats JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS raw_sheet JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS gallery_id TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS album_id TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS cover_image_url TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS photo_count INTEGER DEFAULT 0;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS smug_last_synced_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS smug_sync_status TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS smug_sync_error TEXT;

ALTER TABLE IF EXISTS music_shows
    ADD COLUMN IF NOT EXISTS smug_albums JSONB DEFAULT '[]'::jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS music_shows_show_id_key
    ON music_shows (show_id);

CREATE TABLE IF NOT EXISTS music_people (
    id SERIAL PRIMARY KEY,
    person_id INTEGER UNIQUE NOT NULL,
    name TEXT NOT NULL,
    category TEXT,
    aliases JSONB DEFAULT '[]'::jsonb,
    bands JSONB DEFAULT '[]'::jsonb,
    associations JSONB DEFAULT '[]'::jsonb,
    stats JSONB DEFAULT '{}'::jsonb,
    raw_sheet JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE IF EXISTS music_people
    ADD COLUMN IF NOT EXISTS person_id INTEGER;

ALTER TABLE IF EXISTS music_people
    ADD COLUMN IF NOT EXISTS name TEXT;

ALTER TABLE IF EXISTS music_people
    ADD COLUMN IF NOT EXISTS category TEXT;

ALTER TABLE IF EXISTS music_people
    ADD COLUMN IF NOT EXISTS aliases JSONB DEFAULT '[]'::jsonb;

ALTER TABLE IF EXISTS music_people
    ADD COLUMN IF NOT EXISTS bands JSONB DEFAULT '[]'::jsonb;

ALTER TABLE IF EXISTS music_people
    ADD COLUMN IF NOT EXISTS associations JSONB DEFAULT '[]'::jsonb;

ALTER TABLE IF EXISTS music_people
    ADD COLUMN IF NOT EXISTS stats JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_people
    ADD COLUMN IF NOT EXISTS raw_sheet JSONB DEFAULT '{}'::jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS music_people_person_id_key
    ON music_people (person_id);

CREATE TABLE IF NOT EXISTS music_venues (
    id SERIAL PRIMARY KEY,
    venue_id INTEGER UNIQUE NOT NULL,
    venue_key TEXT UNIQUE,
    venue TEXT NOT NULL,
    city TEXT,
    state TEXT,
    country TEXT,
    region TEXT,
    gps_lat TEXT,
    gps_lng TEXT,
    logo TEXT,
    latitude DOUBLE PRECISION,
    longitude DOUBLE PRECISION,
    description TEXT,
    notes TEXT,
    status TEXT,
    geo JSONB DEFAULT '{}'::jsonb,
    location JSONB DEFAULT '{}'::jsonb,
    media JSONB DEFAULT '{}'::jsonb,
    stats JSONB DEFAULT '{}'::jsonb,
    raw_sheet JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS venue_id INTEGER;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS venue_key TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS venue TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS city TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS state TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS country TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS region TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS gps_lat TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS gps_lng TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS logo TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS description TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS notes TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS status TEXT;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS geo JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS location JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS media JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS stats JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS raw_sheet JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW();

ALTER TABLE IF EXISTS music_venues
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS music_venues_venue_id_key
    ON music_venues (venue_id);

CREATE UNIQUE INDEX IF NOT EXISTS music_venues_venue_key_key
    ON music_venues (venue_key);

CREATE TABLE IF NOT EXISTS system_import_logs (
    id SERIAL PRIMARY KEY,
    area TEXT,
    route TEXT,
    status TEXT,
    rows_read INTEGER DEFAULT 0,
    rows_inserted INTEGER DEFAULT 0,
    rows_updated INTEGER DEFAULT 0,
    error_message TEXT,
    started_at TIMESTAMP,
    finished_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE IF EXISTS system_import_logs
    ADD COLUMN IF NOT EXISTS area TEXT;

ALTER TABLE IF EXISTS system_import_logs
    ADD COLUMN IF NOT EXISTS route TEXT;

ALTER TABLE IF EXISTS system_import_logs
    ADD COLUMN IF NOT EXISTS status TEXT;

ALTER TABLE IF EXISTS system_import_logs
    ADD COLUMN IF NOT EXISTS rows_read INTEGER DEFAULT 0;

ALTER TABLE IF EXISTS system_import_logs
    ADD COLUMN IF NOT EXISTS rows_inserted INTEGER DEFAULT 0;

ALTER TABLE IF EXISTS system_import_logs
    ADD COLUMN IF NOT EXISTS rows_updated INTEGER DEFAULT 0;

ALTER TABLE IF EXISTS system_import_logs
    ADD COLUMN IF NOT EXISTS error_message TEXT;

ALTER TABLE IF EXISTS system_import_logs
    ADD COLUMN IF NOT EXISTS started_at TIMESTAMP;

ALTER TABLE IF EXISTS system_import_logs
    ADD COLUMN IF NOT EXISTS finished_at TIMESTAMP;

ALTER TABLE IF EXISTS system_import_logs
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW();

CREATE INDEX IF NOT EXISTS system_import_logs_area_route_finished_at_idx
    ON system_import_logs (area, route, finished_at DESC);

CREATE TABLE IF NOT EXISTS import_history (
    id SERIAL PRIMARY KEY,
    section TEXT NOT NULL,
    category TEXT NOT NULL,
    source TEXT,
    status TEXT NOT NULL,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ,
    duration_ms INTEGER,
    import_type TEXT,
    source_identifier TEXT,
    rows_fetched INTEGER DEFAULT 0,
    rows_imported INTEGER DEFAULT 0,
    rows_inserted INTEGER DEFAULT 0,
    rows_updated INTEGER DEFAULT 0,
    rows_skipped INTEGER DEFAULT 0,
    total_rows_after_import INTEGER,
    error_message TEXT,
    warnings JSONB DEFAULT '[]'::jsonb,
    errors JSONB DEFAULT '[]'::jsonb,
    meta JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS import_history
    ADD COLUMN IF NOT EXISTS import_type TEXT;

ALTER TABLE IF EXISTS import_history
    ADD COLUMN IF NOT EXISTS source_identifier TEXT;

ALTER TABLE IF EXISTS import_history
    ADD COLUMN IF NOT EXISTS rows_fetched INTEGER DEFAULT 0;

ALTER TABLE IF EXISTS import_history
    ADD COLUMN IF NOT EXISTS rows_inserted INTEGER DEFAULT 0;

ALTER TABLE IF EXISTS import_history
    ADD COLUMN IF NOT EXISTS rows_updated INTEGER DEFAULT 0;

ALTER TABLE IF EXISTS import_history
    ADD COLUMN IF NOT EXISTS total_rows_after_import INTEGER;

ALTER TABLE IF EXISTS import_history
    ADD COLUMN IF NOT EXISTS error_message TEXT;

CREATE INDEX IF NOT EXISTS import_history_section_category_started_at_idx
    ON import_history (section, category, started_at DESC);

CREATE INDEX IF NOT EXISTS import_history_status_started_at_idx
    ON import_history (status, started_at DESC);

CREATE TABLE IF NOT EXISTS import_locks (
    id SERIAL PRIMARY KEY,
    section TEXT NOT NULL,
    category TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    owner TEXT,
    meta JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS import_locks_section_category_status_expires_at_idx
    ON import_locks (section, category, status, expires_at DESC);

CREATE TABLE IF NOT EXISTS stats_snapshots (
    id SERIAL PRIMARY KEY,
    section TEXT NOT NULL,
    category TEXT NOT NULL,
    snapshot_key TEXT NOT NULL,
    data JSONB NOT NULL DEFAULT '{}'::jsonb,
    generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    meta JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS stats_snapshots_section_category_snapshot_key_idx
    ON stats_snapshots (section, category, snapshot_key);

CREATE INDEX IF NOT EXISTS stats_snapshots_section_generated_at_idx
    ON stats_snapshots (section, generated_at DESC);

CREATE TABLE IF NOT EXISTS wrestling_shows (
    id SERIAL PRIMARY KEY,
    show_id INTEGER UNIQUE NOT NULL,
    show_key TEXT UNIQUE NOT NULL,
    promotion TEXT,
    show_name TEXT,
    date TEXT,
    show_date DATE,
    venue_id TEXT,
    venue TEXT,
    city TEXT,
    state TEXT,
    poster TEXT,
    camera_1 TEXT,
    camera_2 TEXT,
    matches JSONB DEFAULT '[]'::jsonb,
    stats JSONB DEFAULT '{}'::jsonb,
    raw_sheet JSONB DEFAULT '[]'::jsonb,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS show_id INTEGER;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS show_key TEXT;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS promotion TEXT;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS show_name TEXT;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS date TEXT;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS show_date DATE;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS venue_id TEXT;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS venue TEXT;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS city TEXT;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS state TEXT;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS poster TEXT;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS camera_1 TEXT;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS camera_2 TEXT;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS matches JSONB DEFAULT '[]'::jsonb;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS stats JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS raw_sheet JSONB DEFAULT '[]'::jsonb;

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW();

ALTER TABLE IF EXISTS wrestling_shows
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS wrestling_shows_show_id_key
    ON wrestling_shows (show_id);

CREATE UNIQUE INDEX IF NOT EXISTS wrestling_shows_show_key_key
    ON wrestling_shows (show_key);

CREATE TABLE IF NOT EXISTS wrestling_people (
    id SERIAL PRIMARY KEY,
    slug TEXT UNIQUE,
    name TEXT NOT NULL,
    category TEXT,
    aliases TEXT[] DEFAULT '{}'::text[],
    teams TEXT[] DEFAULT '{}'::text[],
    notes TEXT,
    portrait_url TEXT,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE IF EXISTS wrestling_people
    ADD COLUMN IF NOT EXISTS slug TEXT;

ALTER TABLE IF EXISTS wrestling_people
    ADD COLUMN IF NOT EXISTS name TEXT;

ALTER TABLE IF EXISTS wrestling_people
    ADD COLUMN IF NOT EXISTS category TEXT;

ALTER TABLE IF EXISTS wrestling_people
    ADD COLUMN IF NOT EXISTS aliases TEXT[] DEFAULT '{}'::text[];

ALTER TABLE IF EXISTS wrestling_people
    ADD COLUMN IF NOT EXISTS teams TEXT[] DEFAULT '{}'::text[];

ALTER TABLE IF EXISTS wrestling_people
    ADD COLUMN IF NOT EXISTS notes TEXT;

ALTER TABLE IF EXISTS wrestling_people
    ADD COLUMN IF NOT EXISTS portrait_url TEXT;

ALTER TABLE IF EXISTS wrestling_people
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW();

ALTER TABLE IF EXISTS wrestling_people
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS wrestling_people_slug_key
    ON wrestling_people (slug);

-- Explicit, bounded Wrestling People refreshes only. No startup/provider scan is required.
-- Separate tables avoid unrelated stats-snapshot rebuild/cleanup namespaces.
CREATE TABLE IF NOT EXISTS wrestling_photo_album_metadata (
    album_id TEXT PRIMARY KEY,
    metadata JSONB NOT NULL,
    fingerprint TEXT NOT NULL,
    verified_at TIMESTAMPTZ NOT NULL,
    CHECK ((metadata->'coverage'->>'complete' = 'true') IS TRUE),
    CHECK ((jsonb_typeof(metadata->'photos') = 'array') IS TRUE)
);

CREATE TABLE IF NOT EXISTS wrestling_person_photo_counts (
    person_id INTEGER PRIMARY KEY,
    verified JSONB,
    last_attempt JSONB NOT NULL,
    attempt_started_at TIMESTAMPTZ NOT NULL,
    CHECK (verified IS NULL OR ((verified->>'complete' = 'true'
      AND (verified->>'photo_count')::bigint >= 0) IS TRUE))
);

CREATE TABLE IF NOT EXISTS wrestling_photo_refresh_operations (
    operation_id UUID PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('pending','running','paused','complete','partial','failed','cancelled')),
    data JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS wrestling_photo_refresh_one_active
    ON wrestling_photo_refresh_operations ((true)) WHERE status IN ('pending','running','paused');

CREATE TABLE IF NOT EXISTS wrestling_venues (
    id SERIAL PRIMARY KEY,
    venue_id TEXT UNIQUE,
    venue_name TEXT NOT NULL,
    city TEXT,
    state TEXT,
    country TEXT,
    region TEXT,
    venue_type TEXT,
    status TEXT,
    latitude DOUBLE PRECISION,
    longitude DOUBLE PRECISION,
    notes TEXT,
    geo JSONB DEFAULT '{}'::jsonb,
    raw_sheet JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS venue_id TEXT;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS venue_name TEXT;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS city TEXT;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS state TEXT;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS country TEXT;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS region TEXT;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS venue_type TEXT;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS status TEXT;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS notes TEXT;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS geo JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS raw_sheet JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW();

ALTER TABLE IF EXISTS wrestling_venues
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS wrestling_venues_venue_id_key
    ON wrestling_venues (venue_id);


-- Inactive Admin session storage; no login/logout behavior is enabled here.
-- Future application code supplies UUIDs and stores SHA-256 digests of high-entropy
-- tokens, never raw tokens; it must enforce expiry, activity and revocation checks.
CREATE TABLE IF NOT EXISTS admin_sessions (
    session_id UUID PRIMARY KEY,
    token_digest BYTEA NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMPTZ,
    CONSTRAINT admin_sessions_token_digest_length_check
        CHECK (octet_length(token_digest) = 32),
    CONSTRAINT admin_sessions_expiry_check
        CHECK (expires_at > created_at),
    CONSTRAINT admin_sessions_activity_check
        CHECK (last_activity_at >= created_at AND last_activity_at < expires_at),
    CONSTRAINT admin_sessions_revocation_check
        CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);

CREATE INDEX IF NOT EXISTS admin_sessions_expires_at_idx
    ON admin_sessions (expires_at);

CREATE INDEX IF NOT EXISTS admin_sessions_active_last_activity_at_idx
    ON admin_sessions (last_activity_at)
    WHERE revoked_at IS NULL;

-- CAL-03: inactive until explicitly configured. No Music/Wrestling data changes.
-- Only normalized public events and operational metadata belong in this row.
CREATE TABLE IF NOT EXISTS calendar_publication_snapshot (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    events JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(events) = 'array'),
    verified_at TIMESTAMPTZ,
    published_at TIMESTAMPTZ,
    valid_until TIMESTAMPTZ,
    credential_version UUID,
    policy_version TEXT,
    attempt_started_at TIMESTAMPTZ,
    attempt_credential_version UUID,
    next_attempt_at TIMESTAMPTZ,
    refresh_status TEXT NOT NULL DEFAULT 'idle'
        CHECK (refresh_status IN ('idle', 'running', 'failed', 'auth_required')),
    last_error_code TEXT,
    CHECK (valid_until IS NULL OR (verified_at IS NOT NULL AND valid_until > verified_at))
);

-- Tokens and PKCE material are AES-256-GCM ciphertext; keys stay in deployment secrets.
-- This table must never be exposed through public endpoints or generic diagnostics.
CREATE TABLE IF NOT EXISTS todoist_oauth_credentials (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    encrypted_tokens TEXT,
    access_expires_at TIMESTAMPTZ,
    scope TEXT CHECK (scope IS NULL OR scope = 'data:read'),
    configuration_id TEXT,
    credential_version UUID,
    blocked BOOLEAN NOT NULL DEFAULT FALSE,
    refresh_in_progress BOOLEAN NOT NULL DEFAULT FALSE,
    last_error_code TEXT,
    oauth_state_hash TEXT CHECK (oauth_state_hash IS NULL OR length(oauth_state_hash) = 64),
    oauth_state_expires_at TIMESTAMPTZ,
    pending_authorization TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
