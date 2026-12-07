-- updated_at: when a score's play result last changed.
--
-- "start" moves on every change of a row, including the one-time fill of a DX score
-- into a legacy row (dx_score NULL) whose score and flags stay the same. Recently
-- updated views then show the time of that import instead of the play. This keeps
-- "start" as it is and derives the time of the play instead.

CREATE FUNCTION dx_intl_score_updated_at(p_player_id integer, p_song_id varchar, p_deluxe boolean,
    p_difficulty smallint, p_score numeric, p_combo dx_intl_combo_flag, p_sync dx_intl_sync_flag,
    p_start timestamptz) RETURNS timestamptz
LANGUAGE sql STABLE AS $$
    SELECT COALESCE((
        SELECT h.start FROM dx_intl_scores_history h
        WHERE h.player_id = p_player_id AND h."end" = p_start
          -- Must match the expression in dx_intl_scores_history_legacy_dx_idx.
          AND left(h.song_id, 8) = left(p_song_id, 8)
          AND h.song_id = p_song_id AND h.deluxe = p_deluxe AND h.difficulty = p_difficulty
          AND h.dx_score IS NULL
          AND (h.score, h.combo_flag, h.sync_flag) = (p_score, p_combo, p_sync)
    ), p_start);
$$;
COMMENT ON FUNCTION dx_intl_score_updated_at IS
    'When the play result (score, combo/sync flags, DX score) of a version that has a DX score '
    'last changed. Unlike "start", it skips the one-time DX score fill of a legacy row: if the '
    'version before p_start had no DX score and the same score and flags, its start is returned. '
    'One step back is enough: dx_score goes from NULL to a value only once and is never cleared.';

-- Hasura computed field updated_at. Rows without a DX score need no lookup.
CREATE FUNCTION dx_intl_scores_updated_at(s dx_intl_scores) RETURNS timestamptz
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN s.dx_score IS NULL THEN s.start
        ELSE dx_intl_score_updated_at(s.player_id, s.song_id, s.deluxe, s.difficulty,
                                      s.score, s.combo_flag, s.sync_flag, s.start) END;
$$;
COMMENT ON FUNCTION dx_intl_scores_updated_at IS
    'Hasura computed field updated_at. Not the row''s last change ("start"): see dx_intl_score_updated_at.';

CREATE FUNCTION dx_intl_scores_with_history_updated_at(s dx_intl_scores_with_history) RETURNS timestamptz
LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN s.dx_score IS NULL THEN s.start
        ELSE dx_intl_score_updated_at(s.player_id, s.song_id, s.deluxe, s.difficulty,
                                      s.score, s.combo_flag, s.sync_flag, s.start) END;
$$;
COMMENT ON FUNCTION dx_intl_scores_with_history_updated_at IS
    'Hasura computed field updated_at. Not the row''s last change ("start"): see dx_intl_score_updated_at.';

-- The lookup above. A DX score fill gives all of a player's filled rows the same "end",
-- so the song is needed as well; its first 8 characters are enough and keep the index
-- small. The other charts of the song that the index also finds were written in the
-- same import, so they are usually on the same heap page as the row looked for.
CREATE INDEX dx_intl_scores_history_legacy_dx_idx
    ON dx_intl_scores_history (player_id, "end", left(song_id, 8)) WHERE dx_score IS NULL;
