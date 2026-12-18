-- M3: isolated, persistent, per-account formal text-model preference.
-- No writes to settings, messages, memories, cognition, or existing tables.
BEGIN;
CREATE TABLE IF NOT EXISTS public.formal_chat_model_preferences (
    user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    revision integer NOT NULL CHECK (revision >= 1),
    model text NULL CHECK (model IS NULL OR model ~ '^gpt-6\.1([-.][a-zA-Z0-9]+)*$')
);
ALTER TABLE public.formal_chat_model_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.formal_chat_model_preferences FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.formal_chat_model_preferences TO service_role;
COMMIT;
