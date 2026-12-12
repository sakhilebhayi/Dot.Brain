-- Dot.Brains initial schema. Run by the owner role (brains-migrate). The application connects as brains_app,
-- which does not own these tables, so row-level security applies to every query it makes.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Every business-scoped table carries company_uuid and is isolated by this setting, set per transaction.
CREATE OR REPLACE FUNCTION brains_company() RETURNS text
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('brains.company', true), '') $$;

CREATE TABLE knowledge_chunks (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_uuid    text NOT NULL,
    source_platform text NOT NULL,
    source_ref      text NOT NULL,          -- the record in the owning platform, e.g. "process:42" or "document:uuid"
    source_version  text,
    title           text NOT NULL,
    trust           text NOT NULL CHECK (trust IN ('established','reported','discussed','external','derived')),
    chunk_index     integer NOT NULL DEFAULT 0,
    content         text NOT NULL,
    embedding       vector(1024) NOT NULL,
    embed_model     text NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz,
    UNIQUE (company_uuid, source_platform, source_ref, chunk_index)
);
CREATE INDEX knowledge_chunks_company ON knowledge_chunks (company_uuid, source_platform, source_ref);
CREATE INDEX knowledge_chunks_embedding ON knowledge_chunks USING hnsw (embedding vector_cosine_ops);

CREATE TABLE conversations (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_uuid text NOT NULL,
    person_uuid  text NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE conversation_turns (
    id              bigserial PRIMARY KEY,
    conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    company_uuid    text NOT NULL,
    request_id      text NOT NULL,
    question        text NOT NULL,
    summary         text NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversation_turns_conv ON conversation_turns (conversation_id, id);

CREATE TABLE actions (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_uuid text NOT NULL,
    person_uuid  text NOT NULL,
    request_id   text NOT NULL,
    platform     text NOT NULL,
    kind         text NOT NULL,
    title        text NOT NULL,
    description  text NOT NULL,
    items        jsonb NOT NULL DEFAULT '[]',
    action_class text NOT NULL,
    status       text NOT NULL,
    reason       text,
    result       jsonb,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX actions_company ON actions (company_uuid, created_at DESC);

-- Append-only, hash-chained per business (ADR-0006 in Dot.Brain): recommendations, preparations, approvals, results.
CREATE TABLE ledger (
    seq          bigserial PRIMARY KEY,
    company_uuid text NOT NULL,
    event        text NOT NULL,
    subject_id   text NOT NULL,
    actor        text NOT NULL,
    payload      jsonb NOT NULL,
    prev_hash    text NOT NULL,
    hash         text NOT NULL UNIQUE,
    created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_company ON ledger (company_uuid, seq);

CREATE TABLE usage_events (
    id            bigserial PRIMARY KEY,
    company_uuid  text NOT NULL,
    request_id    text NOT NULL,
    workload      text NOT NULL,
    provider      text,
    model         text,
    input_tokens  integer NOT NULL DEFAULT 0,
    output_tokens integer NOT NULL DEFAULT 0,
    latency_ms    integer NOT NULL DEFAULT 0,
    ok            boolean NOT NULL,
    error         text,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX usage_events_company_day ON usage_events (company_uuid, created_at);

CREATE TABLE feedback (
    id           bigserial PRIMARY KEY,
    company_uuid text NOT NULL,
    person_uuid  text NOT NULL,
    request_id   text NOT NULL,
    helpful      boolean NOT NULL,
    reason       text,
    created_at   timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['knowledge_chunks','conversations','conversation_turns','actions','ledger','usage_events','feedback'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY tenant ON %I USING (company_uuid = brains_company()) WITH CHECK (company_uuid = brains_company())', t);
    END LOOP;
END $$;

-- The application role: may read and write business rows (RLS-filtered), may only append to the ledger.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brains_app') THEN
        CREATE ROLE brains_app LOGIN NOBYPASSRLS;
    END IF;
END $$;
GRANT USAGE ON SCHEMA public TO brains_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON knowledge_chunks, conversations, conversation_turns, actions, usage_events, feedback TO brains_app;
GRANT SELECT, INSERT ON ledger TO brains_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO brains_app;
