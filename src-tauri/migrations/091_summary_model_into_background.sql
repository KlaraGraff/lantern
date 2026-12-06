-- Migration 091 — book summaries join background work (audit H1a).
--
-- Book summaries had a model setting of their own (`ai_summary_profile_id`)
-- from before background work had one. From now on background work writes
-- them too. Where a background model is already chosen, the summary choice
-- goes, whether it named the same model or another; that model stays in the
-- list. Where only the summary model is chosen it stays: setting it as the
-- background model would start every other background job at once, which
-- nobody asked for. `grounding::summarize` keeps using it until a background
-- model is chosen, and choosing one removes it (`set_settings_bulk`).
DELETE FROM settings
WHERE key = 'ai_summary_profile_id'
  AND EXISTS (
    SELECT 1 FROM settings
    WHERE key = 'ai_background_profile_id' AND trim(value) <> ''
  );
