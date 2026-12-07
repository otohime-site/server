DROP INDEX dx_intl_scores_history_legacy_dx_idx;
DROP FUNCTION dx_intl_scores_with_history_updated_at(dx_intl_scores_with_history);
DROP FUNCTION dx_intl_scores_updated_at(dx_intl_scores);
DROP FUNCTION dx_intl_score_updated_at(integer, varchar, boolean, smallint, numeric,
    dx_intl_combo_flag, dx_intl_sync_flag, timestamptz);
