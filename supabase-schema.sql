-- URL Shortener Database Schema for Supabase
-- Run this SQL in your Supabase SQL Editor

CREATE TABLE IF NOT EXISTS short_urls (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    short_code TEXT NOT NULL UNIQUE,
    original_url TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Create index on short_code for faster lookups
CREATE INDEX IF NOT EXISTS idx_short_urls_code ON short_urls(short_code);

-- Lock the table down: RLS on, with NO policies.
-- The public `anon` key (and signed-in `authenticated` users) get no access at all.
-- Only the Cloudflare Worker can read and write, using the `service_role` key,
-- which bypasses RLS. Never put the service_role key in a browser or app.
ALTER TABLE short_urls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON short_urls FROM anon, authenticated;

-- If you set this up with an older version of this file, remove the open policy:
DROP POLICY IF EXISTS "Allow all operations" ON short_urls;
