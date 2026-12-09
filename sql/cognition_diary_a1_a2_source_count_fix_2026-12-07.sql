-- Hermit Cognition x Diary A2: production source-count repair (2026-12-07).
-- Apply AFTER cognition_diary_a1_a2_live.sql when rebuilding/upgrading a database.
-- Existing production already received this exact constraint repair.
-- Do not re-run merely to install the repository record.
BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.agent_diary
DROP CONSTRAINT agent_diary_source_message_count_check;

ALTER TABLE public.agent_diary
ADD CONSTRAINT agent_diary_source_message_count_check
CHECK (
    source_message_count > 0
    OR (
        source_message_count = 0
        AND cognition_diary_job_id IS NOT NULL
        AND job_id IS NULL
        AND source_message_refs = '[]'::jsonb
    )
);

COMMIT;
