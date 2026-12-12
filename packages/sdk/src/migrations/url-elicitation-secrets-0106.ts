/** Ciphertext-only URL storage; cleanup is independent of session retention. */
export function urlElicitationSecretsMigration(schema: string): string {
    const s = `"${schema.replace(/"/g, '""')}"`;
    return `
CREATE TABLE IF NOT EXISTS ${s}.url_elicitation_secrets (
    session_id TEXT NOT NULL, operation_id TEXT NOT NULL, server_key TEXT NOT NULL,
    generation BIGINT NOT NULL CHECK (generation > 0), elicitation_id TEXT NOT NULL,
    expires_at_ms BIGINT NOT NULL, envelope JSONB NOT NULL,
    PRIMARY KEY (session_id, operation_id, server_key, generation, elicitation_id)
);
CREATE INDEX IF NOT EXISTS url_elicitation_secrets_expiry ON ${s}.url_elicitation_secrets(expires_at_ms);
CREATE TABLE IF NOT EXISTS ${s}.url_elicitation_secret_manifests (
    session_id TEXT NOT NULL, operation_id TEXT NOT NULL, server_key TEXT NOT NULL,
    generation BIGINT NOT NULL, required_ids JSONB NOT NULL, expires_at_ms BIGINT NOT NULL,
    PRIMARY KEY (session_id, operation_id, server_key, generation)
);
CREATE INDEX IF NOT EXISTS url_elicitation_secret_manifests_expiry ON ${s}.url_elicitation_secret_manifests(expires_at_ms);
CREATE TABLE IF NOT EXISTS ${s}.url_elicitation_secret_closures (
    session_id TEXT NOT NULL, operation_id TEXT NOT NULL, expires_at_ms BIGINT NOT NULL,
    PRIMARY KEY (session_id, operation_id)
);
CREATE INDEX IF NOT EXISTS url_elicitation_secret_closures_expiry ON ${s}.url_elicitation_secret_closures(expires_at_ms);

CREATE OR REPLACE FUNCTION ${s}.cms_url_secret_put(p_identity JSONB, p_envelope JSONB, p_required JSONB) RETURNS JSONB AS $$
DECLARE stored_row ${s}.url_elicitation_secrets%ROWTYPE; now_ms BIGINT := floor(extract(epoch FROM clock_timestamp()) * 1000);
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('url-secret:' || (p_identity->>'sessionId') || ':' || (p_identity->>'operationId'), 0));
    IF (p_identity->>'expiresAtMs')::BIGINT <= now_ms OR (p_identity->>'expiresAtMs')::BIGINT > now_ms + 1200000 THEN
        RAISE EXCEPTION 'URL_SECRET_EXPIRED';
    END IF;
    IF EXISTS (SELECT 1 FROM ${s}.url_elicitation_secret_closures WHERE session_id=p_identity->>'sessionId'
        AND operation_id=p_identity->>'operationId' AND expires_at_ms > now_ms) THEN RAISE EXCEPTION 'URL_SECRET_CLOSED'; END IF;
    INSERT INTO ${s}.url_elicitation_secret_manifests VALUES (
        p_identity->>'sessionId',p_identity->>'operationId',p_identity->>'serverKey',(p_identity->>'generation')::BIGINT,
        p_required,(p_identity->>'expiresAtMs')::BIGINT) ON CONFLICT DO NOTHING;
    IF NOT EXISTS (SELECT 1 FROM ${s}.url_elicitation_secret_manifests WHERE session_id=p_identity->>'sessionId'
        AND operation_id=p_identity->>'operationId' AND server_key=p_identity->>'serverKey'
        AND generation=(p_identity->>'generation')::BIGINT AND required_ids=p_required
        AND expires_at_ms=(p_identity->>'expiresAtMs')::BIGINT) THEN RAISE EXCEPTION 'URL_SECRET_CONFLICT'; END IF;
    INSERT INTO ${s}.url_elicitation_secrets(session_id, operation_id, server_key, generation, elicitation_id, expires_at_ms, envelope)
    VALUES (p_identity->>'sessionId',p_identity->>'operationId',p_identity->>'serverKey',(p_identity->>'generation')::BIGINT,
        p_identity->>'elicitationId',(p_identity->>'expiresAtMs')::BIGINT,p_envelope)
    ON CONFLICT DO NOTHING;
    SELECT * INTO STRICT stored_row FROM ${s}.url_elicitation_secrets WHERE session_id=p_identity->>'sessionId'
        AND operation_id=p_identity->>'operationId' AND server_key=p_identity->>'serverKey'
        AND generation=(p_identity->>'generation')::BIGINT AND elicitation_id=p_identity->>'elicitationId';
    RETURN to_jsonb(stored_row);
END; $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_url_secret_get(p_key JSONB) RETURNS JSONB AS $$
    SELECT to_jsonb(t) FROM ${s}.url_elicitation_secrets t WHERE session_id=p_key->>'sessionId'
        AND operation_id=p_key->>'operationId' AND server_key=p_key->>'serverKey'
        AND generation=(p_key->>'generation')::BIGINT AND elicitation_id=p_key->>'elicitationId'
        AND expires_at_ms > floor(extract(epoch FROM clock_timestamp()) * 1000);
$$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION ${s}.cms_url_secret_close(p_session TEXT, p_operation TEXT) RETURNS VOID AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('url-secret:' || p_session || ':' || p_operation, 0));
    INSERT INTO ${s}.url_elicitation_secret_closures VALUES (p_session,p_operation,floor(extract(epoch FROM clock_timestamp()) * 1000) + 1200000)
    ON CONFLICT (session_id,operation_id) DO NOTHING;
    DELETE FROM ${s}.url_elicitation_secrets WHERE session_id=p_session AND operation_id=p_operation;
    DELETE FROM ${s}.url_elicitation_secret_manifests WHERE session_id=p_session AND operation_id=p_operation;
END; $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION ${s}.cms_url_secret_sweep(p_limit INTEGER) RETURNS JSONB AS $$
DECLARE secrets_count INTEGER; manifests_count INTEGER; closures_count INTEGER; now_ms BIGINT := floor(extract(epoch FROM clock_timestamp()) * 1000);
BEGIN
    IF p_limit < 1 OR p_limit > 1000 THEN RAISE EXCEPTION 'URL_SECRET_LIMIT'; END IF;
    WITH gone AS (DELETE FROM ${s}.url_elicitation_secrets WHERE ctid IN (
        SELECT ctid FROM ${s}.url_elicitation_secrets WHERE expires_at_ms <= now_ms ORDER BY expires_at_ms LIMIT p_limit FOR UPDATE SKIP LOCKED
    ) RETURNING 1) SELECT count(*) INTO secrets_count FROM gone;
    WITH gone AS (DELETE FROM ${s}.url_elicitation_secret_manifests WHERE ctid IN (
        SELECT ctid FROM ${s}.url_elicitation_secret_manifests WHERE expires_at_ms <= now_ms ORDER BY expires_at_ms LIMIT p_limit FOR UPDATE SKIP LOCKED
    ) RETURNING 1) SELECT count(*) INTO manifests_count FROM gone;
    WITH gone AS (DELETE FROM ${s}.url_elicitation_secret_closures WHERE ctid IN (
        SELECT ctid FROM ${s}.url_elicitation_secret_closures WHERE expires_at_ms <= now_ms ORDER BY expires_at_ms LIMIT p_limit FOR UPDATE SKIP LOCKED
    ) RETURNING 1) SELECT count(*) INTO closures_count FROM gone;
    RETURN jsonb_build_object('secrets',secrets_count,'manifests',manifests_count,'closures',closures_count);
END; $$ LANGUAGE plpgsql;
`;
}
