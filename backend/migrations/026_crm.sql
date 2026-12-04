-- 026_crm.sql
-- Customers (CRM): the team's own notes, follow-up dates and saved replies.
-- Who a person is (their account, enquiries, WhatsApp chat, quotes, orders)
-- is NOT copied here: crm.service.js matches those rows on phone, email and
-- account every time, so this file stores only what the team adds.
-- See docs/crm.md.
--
-- Rows are keyed by one of the person's identifiers:
--   u:<user id>   p:<E.164 digits, as leads.phone>   e:<lower-case email>
-- A person can own rows under several keys (for example a phone key written
-- before they created an account); the service reads all of them.
--
-- Apply as the table owner (neondb_owner in the Neon SQL editor) BEFORE
-- deploying. Additive only. Rollback (drops every note, follow-up and saved reply):
--   DROP TABLE IF EXISTS crm_notes, crm_people_state, crm_replies;

CREATE TABLE IF NOT EXISTS crm_people_state (
    key VARCHAR(270) PRIMARY KEY CHECK (key ~ '^(u|p|e):.+'),
    -- The next thing to do for this person, and when. Due follow-ups appear
    -- in the "Waiting on us" list.
    next_action_at TIMESTAMP,
    next_action VARCHAR(200),
    -- "Done": everything they sent up to this moment has been dealt with.
    cleared_at TIMESTAMP,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS crm_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    key VARCHAR(270) NOT NULL CHECK (key ~ '^(u|p|e):.+'),
    body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
    author_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_crm_notes_key ON crm_notes(key, created_at DESC);

-- Answers the team sends often. {name}, {product} and {price} are filled in
-- from the person when the reply is inserted.
CREATE TABLE IF NOT EXISTS crm_replies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(80) NOT NULL CHECK (char_length(btrim(title)) > 0),
    body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4096),
    created_at TIMESTAMP NOT NULL DEFAULT now(),
    updated_at TIMESTAMP NOT NULL DEFAULT now()
);

CREATE OR REPLACE TRIGGER trigger_update_crm_replies_updated_at BEFORE UPDATE ON crm_replies
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- The app role exists in production only; skip quietly elsewhere (tests, local).
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'protodesign_user') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON crm_people_state, crm_notes, crm_replies TO protodesign_user;
    END IF;
END $$;
