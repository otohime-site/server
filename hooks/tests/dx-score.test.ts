// dx_score / max_dx_score on dx_intl_scores (see the baseline migration,
// migrations/default/1795720325269_init), and the
// updated_at computed field (see
// migrations/default/1796662529644_dx_intl_scores_updated_at). Needs
// TEST_DATABASE_URL, see tests/database.ts.
import assert from "node:assert/strict"
import { after, before, describe, test } from "node:test"
import type { Sql } from "postgres"

import { createDatabase, skip, type TestDatabase } from "./database.ts"
import { songId } from "./songs.ts"

let db: TestDatabase
let sql: Sql
let players = 0

const song = songId("Song")
const songA = songId("Song A")
const songB = songId("Song B")
const songC = songId("Song C")
// Two ids with the same first 8 characters, which the index on history keys on.
// No two real songs share them, so songY is made up from songX.
const songX = songId("Song X")
const songY = songX.slice(0, 8) + songId("Song Y").slice(8)
const songTitles = {
  [song]: "Song",
  [songA]: "Song A",
  [songB]: "Song B",
  [songC]: "Song C",
  [songX]: "Song X",
  [songY]: "Song Y",
}

before(async () => {
  if (skip) return
  db = await createDatabase()
  sql = db.sql
  for (const [id, title] of Object.entries(songTitles)) {
    await sql`INSERT INTO dx_intl_songs (id, category, title, "order") VALUES (${id}, 1, ${title}, 1)`
    await sql`INSERT INTO dx_intl_variants (song_id, deluxe, version, active) VALUES (${id}, true, 1, true)`
    await sql`INSERT INTO dx_intl_charts (song_id, deluxe, difficulty, level) VALUES (${id}, true, 3, '13')`
  }
})
after(async () => {
  await db?.drop()
})

const newPlayer = async () => {
  const n = ++players
  await sql`INSERT INTO users (id) VALUES (${`user${n}`})`
  const [{ id }] = await sql<{ id: number }[]>`
    INSERT INTO dx_intl_players (user_id, nickname, private)
    VALUES (${`user${n}`}, ${`player${n}`}, false) RETURNING id`
  return id
}

interface Play {
  score: number
  dx: number | null
  max: number | null
  combo?: string
  song?: string
}

// The importer's upsert as the updated bookmarklet sends it.
const upsert = (playerId: number, p: Play) => sql`
  INSERT INTO dx_intl_scores (player_id, song_id, deluxe, difficulty, score, combo_flag, sync_flag, dx_score, max_dx_score)
  VALUES (${playerId}, ${p.song ?? song}, true, 3, ${p.score}, ${p.combo ?? ""}, '', ${p.dx}, ${p.max})
  ON CONFLICT ON CONSTRAINT dx_intl_scores_player_id_song_id_deluxe_difficulty_key DO UPDATE SET
    score = EXCLUDED.score, combo_flag = EXCLUDED.combo_flag, sync_flag = EXCLUDED.sync_flag,
    dx_score = EXCLUDED.dx_score, max_dx_score = EXCLUDED.max_dx_score`

// The upsert of a bookmarklet loaded before the deploy: no DX score columns.
const oldClientUpsert = (playerId: number, score: number) => sql`
  INSERT INTO dx_intl_scores (player_id, song_id, deluxe, difficulty, score, combo_flag, sync_flag)
  VALUES (${playerId}, ${song}, true, 3, ${score}, '', '')
  ON CONFLICT ON CONSTRAINT dx_intl_scores_player_id_song_id_deluxe_difficulty_key DO UPDATE SET
    score = EXCLUDED.score, combo_flag = EXCLUDED.combo_flag, sync_flag = EXCLUDED.sync_flag`

/** A row imported before the migration: both DX score columns NULL. */
const legacyScore = async (playerId: number, score: number, id = song) => {
  await sql.begin(async (tx) => {
    await tx`ALTER TABLE dx_intl_scores DISABLE TRIGGER dx_intl_scores_require_dx_score`
    await tx`
      INSERT INTO dx_intl_scores (player_id, song_id, deluxe, difficulty, score, combo_flag, sync_flag)
      VALUES (${playerId}, ${id}, true, 3, ${score}, '', '')`
    await tx`ALTER TABLE dx_intl_scores ENABLE TRIGGER dx_intl_scores_require_dx_score`
  })
}

const violates = (constraint: string) => (e: unknown) => {
  assert.equal((e as { constraint_name?: string }).constraint_name, constraint)
  return true
}
const requiresDxScore = /dx_score is required for new scores/

describe("DX score rules", { skip }, () => {
  for (const [name, play] of [
    [
      "a full DX score with 101%",
      { score: 101, dx: 3000, max: 3000, combo: "ap+" },
    ],
    [
      "101% without a full DX score",
      { score: 101, dx: 2990, max: 3000, combo: "ap+" },
    ],
    [
      "a DX score of 0 (played only before maimai DX)",
      { score: 97, dx: 0, max: 3000 },
    ],
  ] as const) {
    test(`accepts ${name}`, async () => {
      await upsert(await newPlayer(), play)
    })
  }

  for (const [name, play, constraint] of [
    [
      "only one of the two",
      { score: 99, dx: 100, max: null },
      "dx_intl_scores_dx_score_pair_check",
    ],
    [
      "a maximum that is not a multiple of 3",
      { score: 99, dx: 100, max: 3001 },
      "dx_intl_scores_max_dx_score_check",
    ],
    [
      "a maximum of 0",
      { score: 101, dx: 0, max: 0 },
      "dx_intl_scores_max_dx_score_check",
    ],
    [
      "a DX score above the maximum",
      { score: 99, dx: 3003, max: 3000 },
      "dx_intl_scores_dx_score_check",
    ],
    [
      "a negative DX score",
      { score: 99, dx: -3, max: 3000 },
      "dx_intl_scores_dx_score_check",
    ],
    [
      "a full DX score below 101%",
      { score: 100.5, dx: 3000, max: 3000 },
      "dx_intl_scores_dx_score_max_check",
    ],
  ] as const) {
    test(`rejects ${name}`, async () => {
      await assert.rejects(
        upsert(await newPlayer(), play),
        violates(constraint),
      )
    })
  }
})

describe("a DX score is required for new play results", { skip }, () => {
  test("inserting a score without it is rejected", async () => {
    await assert.rejects(
      upsert(await newPlayer(), { score: 99, dx: null, max: null }),
      requiresDxScore,
    )
  })

  test("a bookmarklet from before the deploy is rejected, even when nothing changed", async () => {
    const p = await newPlayer()
    await legacyScore(p, 99)
    await assert.rejects(oldClientUpsert(p, 99), requiresDxScore)
  })

  test("a legacy row gets its DX score, and history keeps the version without it", async () => {
    const p = await newPlayer()
    await legacyScore(p, 99)
    await upsert(p, { score: 99, dx: 2500, max: 3000 })
    const rows = await sql`
      SELECT dx_score FROM dx_intl_scores_with_history WHERE player_id = ${p} ORDER BY start`
    assert.deepEqual(
      rows.map((r) => r.dx_score),
      [null, 2500],
    )
  })

  test("a legacy row's play result cannot change without a DX score", async () => {
    const p = await newPlayer()
    await legacyScore(p, 99)
    await assert.rejects(
      sql`UPDATE dx_intl_scores SET score = 100 WHERE player_id = ${p}`,
      requiresDxScore,
    )
  })

  test("a legacy row follows a song id rename", async () => {
    const p = await newPlayer()
    // A title change changes the id, which is a hash of the title.
    const oldId = songId("Old Title")
    const newId = songId("New Title")
    await sql`INSERT INTO dx_intl_songs (id, category, title, "order") VALUES (${oldId}, 1, 'Old Title', 2)`
    await sql`INSERT INTO dx_intl_variants (song_id, deluxe, version, active) VALUES (${oldId}, true, 1, true)`
    await sql`INSERT INTO dx_intl_charts (song_id, deluxe, difficulty, level) VALUES (${oldId}, true, 3, '13')`
    await legacyScore(p, 99, oldId)
    await sql`UPDATE dx_intl_songs SET id = ${newId}, title = 'New Title' WHERE id = ${oldId}`
    const rows =
      await sql`SELECT song_id, dx_score FROM dx_intl_scores WHERE player_id = ${p}`
    assert.deepEqual([...rows], [{ song_id: newId, dx_score: null }])
  })

  test("a recorded DX score cannot be cleared", async () => {
    const p = await newPlayer()
    await upsert(p, { score: 99, dx: 2500, max: 3000 })
    await assert.rejects(
      upsert(p, { score: 99, dx: null, max: null }),
      requiresDxScore,
    )
  })

  test("history keeps the previous DX score", async () => {
    const p = await newPlayer()
    await upsert(p, { score: 99, dx: 2500, max: 3000 })
    await upsert(p, { score: 99, dx: 2600, max: 3000 })
    const rows = await sql`
      SELECT dx_score, max_dx_score FROM dx_intl_scores_history WHERE player_id = ${p}`
    assert.deepEqual([...rows], [{ dx_score: 2500, max_dx_score: 3000 }])
  })
})

describe("updated_at", { skip }, () => {
  /** One import: every play in one transaction. Returns its timestamp. */
  const importAt = (playerId: number, plays: Required<Omit<Play, "max">>[]) =>
    sql.begin(async (tx) => {
      for (const p of plays) {
        await tx`
          INSERT INTO dx_intl_scores (player_id, song_id, deluxe, difficulty, score, combo_flag, sync_flag, dx_score, max_dx_score)
          VALUES (${playerId}, ${p.song}, true, 3, ${p.score}, ${p.combo}, '', ${p.dx}, 3000)
          ON CONFLICT ON CONSTRAINT dx_intl_scores_player_id_song_id_deluxe_difficulty_key DO UPDATE SET
            score = EXCLUDED.score, combo_flag = EXCLUDED.combo_flag, sync_flag = EXCLUDED.sync_flag,
            dx_score = EXCLUDED.dx_score, max_dx_score = EXCLUDED.max_dx_score`
      }
      const [{ t }] = await tx<
        { t: Date }[]
      >`SELECT transaction_timestamp() AS t`
      return t
    })

  /** Legacy rows (no DX score), all in one transaction. */
  const legacyAt = (playerId: number, songs: string[], score = 99) =>
    sql.begin(async (tx) => {
      await tx`ALTER TABLE dx_intl_scores DISABLE TRIGGER dx_intl_scores_require_dx_score`
      for (const song of songs) {
        await tx`
          INSERT INTO dx_intl_scores (player_id, song_id, deluxe, difficulty, score, combo_flag, sync_flag)
          VALUES (${playerId}, ${song}, true, 3, ${score}, '', '')`
      }
      await tx`ALTER TABLE dx_intl_scores ENABLE TRIGGER dx_intl_scores_require_dx_score`
      const [{ t }] = await tx<
        { t: Date }[]
      >`SELECT transaction_timestamp() AS t`
      return t
    })

  /** song_id -> updated_at of the current rows. */
  const current = async (playerId: number) => {
    const rows = await sql<
      { song_id: string; start: Date; updated_at: Date }[]
    >`
      SELECT song_id, start, dx_intl_scores_updated_at(s) AS updated_at
      FROM dx_intl_scores s WHERE player_id = ${playerId}`
    return Object.fromEntries(rows.map((r) => [r.song_id, r]))
  }

  const withHistory = (playerId: number, song: string) =>
    sql<{ start: Date; dx_score: number | null; updated_at: Date }[]>`
      SELECT start, dx_score, dx_intl_scores_with_history_updated_at(s) AS updated_at
      FROM dx_intl_scores_with_history s
      WHERE player_id = ${playerId} AND song_id = ${song} ORDER BY start`

  const play = (song: string, score: number, dx: number, combo = "") => ({
    song,
    score,
    dx,
    combo,
  })

  test("a DX score fill keeps the time of the play it belongs to", async () => {
    const p = await newPlayer()
    const t1 = await legacyAt(p, [songA, songB, songC])
    // A and C: same play result, DX score filled in. B: a new play.
    const t2 = await importAt(p, [
      play(songA, 99, 2400),
      play(songB, 100, 2400),
      play(songC, 99, 2400),
    ])
    // A: a new play. C: re-sent unchanged (skipped, no new version).
    const t3 = await importAt(p, [
      play(songA, 100, 2430),
      play(songB, 100, 2400),
      play(songC, 99, 2400),
    ])
    const rows = await current(p)
    assert.deepEqual(rows[songA].updated_at, t3)
    assert.deepEqual(rows[songB].updated_at, t2)
    assert.deepEqual(rows[songC].updated_at, t1)
    assert.deepEqual(rows[songC].start, t2, "start keeps its meaning")

    // A's history: 99/NA from t1, 99/80% from t2 (the fill of the t1 play), 100/81% from t3.
    assert.deepEqual(
      (await withHistory(p, songA)).map((r) => [
        r.start,
        r.dx_score,
        r.updated_at,
      ]),
      [
        [t1, null, t1],
        [t2, 2400, t1],
        [t3, 2430, t3],
      ],
    )
  })

  test("a fresh insert is updated at its start", async () => {
    const p = await newPlayer()
    const t = await importAt(p, [play(songA, 99, 2400)])
    const rows = await current(p)
    assert.deepEqual(rows[songA].start, t)
    assert.deepEqual(rows[songA].updated_at, t)
  })

  test("a DX-score-only change after the fill is a new play", async () => {
    const p = await newPlayer()
    const t1 = await legacyAt(p, [songA])
    await importAt(p, [play(songA, 99, 2400)])
    assert.deepEqual((await current(p))[songA].updated_at, t1)
    const t3 = await importAt(p, [play(songA, 99, 2430)])
    assert.deepEqual((await current(p))[songA].updated_at, t3)
  })

  test("a combo or sync flag change with the fill is a new play", async () => {
    const p = await newPlayer()
    await legacyAt(p, [songA])
    const t2 = await importAt(p, [play(songA, 99, 2400, "fc")])
    assert.deepEqual((await current(p))[songA].updated_at, t2)
  })

  test("only the player's own chart history is looked at", async () => {
    const p = await newPlayer()
    const q = await newPlayer()
    await legacyAt(q, [songA, songB])
    // Same play result as q's legacy rows, but p's own rows are fresh.
    const t = await importAt(p, [play(songA, 99, 2400), play(songB, 99, 2400)])
    await importAt(q, [play(songA, 99, 2400)])
    const rows = await current(p)
    assert.deepEqual(rows[songA].updated_at, t)
    assert.deepEqual(rows[songB].updated_at, t)
  })

  test("songs sharing the indexed prefix of song_id are told apart", async () => {
    const p = await newPlayer()
    await legacyAt(p, [songX], 98)
    const ty = await legacyAt(p, [songY], 99)
    // songX: a new play (98 -> 99), with the same result as songY's version without a DX score.
    const t2 = await importAt(p, [play(songX, 99, 2400), play(songY, 99, 2400)])
    const rows = await current(p)
    assert.deepEqual(rows[songX].updated_at, t2)
    assert.deepEqual(rows[songY].updated_at, ty)
  })

  test("a song renamed as the README says keeps its times and history", async () => {
    const oldId = songId("Before Rename")
    const newId = songId("After Rename")
    await sql`INSERT INTO dx_intl_songs (id, category, title, "order") VALUES (${oldId}, 1, 'Before Rename', 3)`
    await sql`INSERT INTO dx_intl_variants (song_id, deluxe, version, active) VALUES (${oldId}, true, 1, true)`
    await sql`INSERT INTO dx_intl_charts (song_id, deluxe, difficulty, level) VALUES (${oldId}, true, 3, '13')`
    const p = await newPlayer() // a legacy row, filled in after the rename
    const t1 = await legacyAt(p, [oldId])
    const q = await newPlayer() // a row with history from before the rename
    await importAt(q, [play(oldId, 99, 2400)])
    const tq = await importAt(q, [play(oldId, 100, 2430)])

    // The procedure in README.md ("Score history"), as one migration runs it.
    await sql.begin(async (tx) => {
      await tx`ALTER TABLE dx_intl_scores DISABLE TRIGGER dx_intl_scores_system_time_generated_always`
      await tx`ALTER TABLE dx_intl_scores DISABLE TRIGGER dx_intl_scores_system_time_write_history`
      await tx`GRANT UPDATE ON dx_intl_scores_history TO CURRENT_USER`
      await tx`UPDATE dx_intl_songs SET id = ${newId}, title = 'After Rename' WHERE id = ${oldId}`
      await tx`UPDATE dx_intl_scores_history SET song_id = ${newId} WHERE song_id = ${oldId}`
      await tx`REVOKE UPDATE ON dx_intl_scores_history FROM CURRENT_USER`
      await tx`ALTER TABLE dx_intl_scores ENABLE TRIGGER dx_intl_scores_system_time_write_history`
      await tx`ALTER TABLE dx_intl_scores ENABLE TRIGGER dx_intl_scores_system_time_generated_always`
    })

    assert.deepEqual((await current(p))[newId].start, t1)
    assert.deepEqual((await current(q))[newId].start, tq)
    assert.deepEqual(
      (await withHistory(q, newId)).map((r) => r.dx_score),
      [2400, 2430],
    )
    await importAt(p, [play(newId, 99, 2400)])
    assert.deepEqual((await current(p))[newId].updated_at, t1)
    // History is read-only again.
    await assert.rejects(
      sql`UPDATE dx_intl_scores_history SET score = 0 WHERE song_id = ${newId}`,
      /permission denied/,
    )
  })
})
