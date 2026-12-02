-- Hermit Cognition × Diary A1 + A2, REAL production migration.
-- Run once in the existing Supabase SQL editor BEFORE deploying the backend.
-- Does not create a shadow database or modify existing diary rows.
-- An explicit cognition source is used; no chat message IDs are fabricated.
BEGIN;

CREATE TABLE IF NOT EXISTS public.cognition_diary_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL,
    agent_id text NOT NULL CHECK (agent_id = 'star'),
    cognition_key text NOT NULL,
    topic text NOT NULL CHECK (char_length(topic) BETWEEN 1 AND 100),
    focus text NOT NULL CHECK (char_length(focus) BETWEEN 1 AND 400),
    visibility text NOT NULL CHECK (visibility IN ('shared','locked')),
    timezone text NOT NULL,
    source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
    status text NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending','processing','failed','written','skipped','dead')),
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    lease_token uuid,
    lease_expires_at timestamptz,
    retry_after timestamptz,
    diary_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(user_id, agent_id, cognition_key),
    CHECK (char_length(cognition_key) BETWEEN 1 AND 220),
    CHECK (char_length(timezone) BETWEEN 1 AND 80)
);
CREATE INDEX IF NOT EXISTS cognition_diary_jobs_ready_idx
    ON public.cognition_diary_jobs(user_id, agent_id, created_at)
    WHERE status IN ('pending','processing','failed');
ALTER TABLE public.cognition_diary_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.cognition_diary_jobs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.cognition_diary_jobs TO service_role;

-- Existing Daily Diary writes still use job_id -> diary_review_jobs. A Cognition
-- entry points to its OWN real job instead. No false daily/backfill job needed.
ALTER TABLE public.agent_diary ADD COLUMN IF NOT EXISTS cognition_diary_job_id uuid
    REFERENCES public.cognition_diary_jobs(id);
ALTER TABLE public.agent_diary ALTER COLUMN job_id DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS agent_diary_one_per_cognition_job
    ON public.agent_diary(cognition_diary_job_id)
    WHERE cognition_diary_job_id IS NOT NULL;
-- Keep the existing topic-based diary navigation working, but represent
-- Cognition as its OWN genuine source instead of a fabricated message anchor.
ALTER TABLE public.diary_topics ADD COLUMN IF NOT EXISTS cognition_diary_job_id uuid
    REFERENCES public.cognition_diary_jobs(id);
ALTER TABLE public.diary_topics ALTER COLUMN anchor_message_id DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS diary_topic_one_per_cognition_job
    ON public.diary_topics(cognition_diary_job_id)
    WHERE cognition_diary_job_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.cognition_diary_enqueue(
    p_user_id uuid, p_agent_id text, p_cognition_key text,
    p_topic text, p_focus text, p_visibility text,
    p_timezone text, p_source_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE v_job public.cognition_diary_jobs%ROWTYPE;
BEGIN
    IF coalesce(auth.role(), current_setting('request.jwt.claim.role', true), '') <> 'service_role' THEN
        RAISE EXCEPTION 'cognition_diary_forbidden';
    END IF;
    IF p_user_id IS NULL OR p_agent_id <> 'star' OR
       char_length(p_cognition_key) NOT BETWEEN 1 AND 220 OR
       char_length(trim(p_topic)) NOT BETWEEN 1 AND 100 OR
       char_length(trim(p_focus)) NOT BETWEEN 1 AND 400 OR
       p_visibility NOT IN ('shared','locked') OR
       char_length(p_timezone) NOT BETWEEN 1 AND 80 OR
       p_source_hash !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'invalid_cognition_diary_enqueue';
    END IF;
    INSERT INTO public.cognition_diary_jobs (
        user_id, agent_id, cognition_key, topic, focus, visibility, timezone, source_hash)
    VALUES (p_user_id, p_agent_id, p_cognition_key, trim(p_topic), trim(p_focus),
        p_visibility, p_timezone, p_source_hash)
    ON CONFLICT (user_id, agent_id, cognition_key) DO NOTHING;
    SELECT * INTO v_job FROM public.cognition_diary_jobs
    WHERE user_id=p_user_id AND agent_id=p_agent_id AND cognition_key=p_cognition_key;
    -- Never silently change intent/visibility under the same idempotency key.
    IF v_job.topic IS DISTINCT FROM trim(p_topic) OR
       v_job.focus IS DISTINCT FROM trim(p_focus) OR
       v_job.visibility IS DISTINCT FROM p_visibility OR
       v_job.source_hash IS DISTINCT FROM p_source_hash THEN
        RAISE EXCEPTION 'cognition_diary_intent_conflict';
    END IF;
    RETURN jsonb_build_object('accepted',true,'status',v_job.status);
END $fn$;

CREATE OR REPLACE FUNCTION public.cognition_diary_claim(
    p_user_id uuid, p_agent_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE v_job public.cognition_diary_jobs%ROWTYPE;
BEGIN
    IF coalesce(auth.role(), current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       OR p_user_id IS NULL OR p_agent_id <> 'star' THEN
        RAISE EXCEPTION 'cognition_diary_forbidden';
    END IF;
    SELECT * INTO v_job FROM public.cognition_diary_jobs
    WHERE user_id=p_user_id AND agent_id=p_agent_id AND
        (status='pending' OR
         (status='failed' AND (retry_after IS NULL OR retry_after <= now())) OR
         (status='processing' AND lease_expires_at < now()))
    ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT 1;
    IF NOT FOUND THEN RETURN jsonb_build_object('claimed',false); END IF;
    UPDATE public.cognition_diary_jobs SET status='processing',
        attempt_count=attempt_count+1, lease_token=gen_random_uuid(),
        lease_expires_at=now()+interval '15 minutes', retry_after=NULL, updated_at=now()
    WHERE id=v_job.id RETURNING * INTO v_job;
    RETURN jsonb_build_object('claimed',true,'jobId',v_job.id,
        'leaseToken',v_job.lease_token,'topic',v_job.topic,'focus',v_job.focus,
        'visibility',v_job.visibility,'createdAt',v_job.created_at);
END $fn$;

CREATE OR REPLACE FUNCTION public.cognition_diary_finish(
    p_user_id uuid, p_agent_id text, p_job_id uuid, p_lease_token uuid,
    p_result jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE v_job public.cognition_diary_jobs%ROWTYPE;
        v_title text; v_body text; v_topics jsonb; v_diary_id uuid; v_topic_id uuid;
BEGIN
    IF coalesce(auth.role(), current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       OR p_user_id IS NULL OR p_agent_id <> 'star' THEN
        RAISE EXCEPTION 'cognition_diary_forbidden';
    END IF;
    SELECT * INTO v_job FROM public.cognition_diary_jobs
      WHERE id=p_job_id AND user_id=p_user_id AND agent_id=p_agent_id
        AND status='processing' AND lease_token=p_lease_token
        AND lease_expires_at > now() FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'cognition_diary_lease_lost'; END IF;
    IF jsonb_typeof(p_result) <> 'object' OR
       p_result->>'action' NOT IN ('write','none') THEN
        RAISE EXCEPTION 'invalid_cognition_diary_result';
    END IF;
    IF p_result->>'action' = 'none' THEN
        UPDATE public.cognition_diary_jobs SET status='skipped',
            lease_token=NULL, lease_expires_at=NULL, retry_after=NULL, updated_at=now()
        WHERE id=v_job.id;
        RETURN jsonb_build_object('ok',true,'status','skipped');
    END IF;
    v_title := trim(coalesce(p_result->>'title',''));
    v_body := trim(coalesce(p_result->>'body',''));
    v_topics := p_result->'topics';
    IF char_length(v_title) NOT BETWEEN 1 AND 160 OR
       char_length(v_body) NOT BETWEEN 25 AND 10000 OR
       jsonb_typeof(v_topics) <> 'array' OR jsonb_array_length(v_topics)>12 OR
       EXISTS (SELECT 1 FROM jsonb_array_elements(v_topics) AS t(value)
               WHERE jsonb_typeof(t.value)<>'string' OR char_length(t.value #>> '{}')>60) THEN
        RAISE EXCEPTION 'invalid_cognition_diary_body';
    END IF;
    -- A genuine cognition job FK is the topic source. No fabricated chat ID.
    INSERT INTO public.diary_topics (
        user_id,agent_id,anchor_message_id,cognition_diary_job_id,label,note,status,
        source_message_refs,last_reviewed_at)
    VALUES (p_user_id,p_agent_id,NULL,v_job.id,v_job.topic,
        left(v_job.focus,500),'active','[]'::jsonb,now())
    RETURNING id INTO v_topic_id;
    -- All writes, INCLUDING locked visibility, happen in this one transaction.
    INSERT INTO public.agent_diary (
        user_id,agent_id,job_id,cognition_diary_job_id,diary_index,
        diary_topic_id,period_start,period_end,timezone,title,body,topics,
        source_message_count,source_hash,source_message_refs,visibility)
    VALUES (p_user_id,p_agent_id,NULL,v_job.id,1,v_topic_id,
        v_job.created_at,v_job.created_at+interval '1 second',v_job.timezone,
        v_title,v_body,v_topics,0,v_job.source_hash,'[]'::jsonb,v_job.visibility)
    RETURNING id INTO v_diary_id;
    UPDATE public.diary_topics SET diary_id=v_diary_id WHERE id=v_topic_id;
    UPDATE public.cognition_diary_jobs SET status='written',diary_id=v_diary_id,
        lease_token=NULL,lease_expires_at=NULL,retry_after=NULL,updated_at=now()
    WHERE id=v_job.id;
    RETURN jsonb_build_object('ok',true,'status','written');
END $fn$;

CREATE OR REPLACE FUNCTION public.cognition_diary_fail(
    p_user_id uuid,p_agent_id text,p_job_id uuid,p_lease_token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE v_attempt integer;
BEGIN
    IF coalesce(auth.role(), current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       OR p_user_id IS NULL OR p_agent_id <> 'star' THEN
        RAISE EXCEPTION 'cognition_diary_forbidden';
    END IF;
    SELECT attempt_count INTO v_attempt FROM public.cognition_diary_jobs
    WHERE id=p_job_id AND user_id=p_user_id AND agent_id=p_agent_id
        AND status='processing' AND lease_token=p_lease_token FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE public.cognition_diary_jobs SET
        status=CASE WHEN v_attempt>=12 THEN 'dead' ELSE 'failed' END,
        retry_after=CASE WHEN v_attempt>=12 THEN NULL
            ELSE now()+make_interval(mins=>least(60,5*v_attempt)) END,
        lease_token=NULL,lease_expires_at=NULL,updated_at=now()
    WHERE id=p_job_id;
    RETURN true;
END $fn$;

-- Supabase usually allows EXECUTE to PUBLIC by default; close it explicitly.
REVOKE ALL ON FUNCTION public.cognition_diary_enqueue(uuid,text,text,text,text,text,text,text)
    FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.cognition_diary_claim(uuid,text)
    FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.cognition_diary_finish(uuid,text,uuid,uuid,jsonb)
    FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.cognition_diary_fail(uuid,text,uuid,uuid)
    FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cognition_diary_enqueue(uuid,text,text,text,text,text,text,text)
    TO service_role;
GRANT EXECUTE ON FUNCTION public.cognition_diary_claim(uuid,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.cognition_diary_finish(uuid,text,uuid,uuid,jsonb)
    TO service_role;
GRANT EXECUTE ON FUNCTION public.cognition_diary_fail(uuid,text,uuid,uuid)
    TO service_role;
NOTIFY pgrst, 'reload schema';
COMMIT;
