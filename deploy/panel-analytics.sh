#!/usr/bin/env bash
# Player analytics for the server panel (docs/server-panel.md): counts read from the games'
# PostgreSQL databases, written as one JSON file that server-monitor serves (--analytics).
#
#   panel-analytics.sh OUT.json "Name=database" ["Name=database" ...]
#
# Runs as the postgres user from panel-analytics.timer. Every session is read-only with a statement
# timeout. The file holds totals only: no player names, ids, addresses or event properties other
# than the match mode and result. A database with an events table (<database>_events) also gets
# event totals; the game sends events only for players who agreed to usage statistics.
set -euo pipefail
OUT="${1:?output file}"; shift
[ $# -gt 0 ] || { echo "no databases given" >&2; exit 2; }
export PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=10s -c timezone=Europe/Istanbul'
export PGCLIENTENCODING=UTF8
DAYS=90
run() { psql -X -qAt -v ON_ERROR_STOP=1 -v days="$DAYS" "$@"; }

accounts() {
  run -d "$1" <<'SQL'
WITH d AS (SELECT generate_series(current_date - (:days - 1), current_date, interval '1 day')::date AS day),
seen AS (
  SELECT u.id, u.created_at,
         greatest(u.last_login_at, (SELECT max(s.last_seen_at) FROM sessions s WHERE s.user_id = u.id)) AS last
  FROM users u),
nu AS (SELECT created_at::date AS day, count(*) AS n FROM users GROUP BY 1),
mt AS (SELECT finished_at::date AS day, count(*) AS n FROM match_history GROUP BY 1)
SELECT json_build_object(
  'days', (SELECT json_agg(day ORDER BY day) FROM d),
  'new', (SELECT json_agg(coalesce(nu.n, 0) ORDER BY d.day) FROM d LEFT JOIN nu USING (day)),
  'matches', (SELECT json_agg(coalesce(mt.n, 0) ORDER BY d.day) FROM d LEFT JOIN mt USING (day)),
  'users', (SELECT count(*) FROM users),
  'matches_total', (SELECT count(*) FROM match_history),
  'active_1d', (SELECT count(*) FROM seen WHERE last >= now() - interval '1 day'),
  'active_7d', (SELECT count(*) FROM seen WHERE last >= now() - interval '7 days'),
  'active_30d', (SELECT count(*) FROM seen WHERE last >= now() - interval '30 days'),
  'd1_of', (SELECT count(*) FROM seen WHERE created_at <= now() - interval '1 day'),
  'd1', (SELECT count(*) FROM seen WHERE created_at <= now() - interval '1 day' AND last >= created_at + interval '1 day'),
  'd7_of', (SELECT count(*) FROM seen WHERE created_at <= now() - interval '7 days'),
  'd7', (SELECT count(*) FROM seen WHERE created_at <= now() - interval '7 days' AND last >= created_at + interval '7 days'));
SQL
}

# Totals for the last 7, 30 and 90 days, so the page can switch ranges without another query.
events() {
  run -d "$1" -v ev="$1_events" <<'SQL'
WITH d AS (SELECT generate_series(current_date - (:days - 1), current_date, interval '1 day')::date AS day),
e AS MATERIALIZED (
  SELECT user_id, name, props, platform, received_at::date AS day FROM :"ev"
  WHERE received_at >= current_date - (:days - 1)),
r AS (SELECT unnest(ARRAY[7, 30, 90]) AS span),
au AS (SELECT day, count(DISTINCT user_id) AS n FROM e GROUP BY 1)
SELECT json_build_object(
  'active', (SELECT json_agg(coalesce(au.n, 0) ORDER BY d.day) FROM d LEFT JOIN au USING (day)),
  'ranges', (SELECT json_object_agg(span, json_build_object(
    'users', (SELECT count(DISTINCT user_id) FROM e WHERE day > current_date - span),
    'names', (SELECT coalesce(json_agg(x ORDER BY x.n DESC, x.name), '[]') FROM (
      SELECT name, count(*) AS n, count(DISTINCT user_id) AS users FROM e
      WHERE day > current_date - span GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 40) x),
    'platforms', (SELECT coalesce(json_agg(x ORDER BY x.users DESC, x.name), '[]') FROM (
      SELECT left(platform, 40) AS name, count(DISTINCT user_id) AS users FROM e
      WHERE day > current_date - span GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 12) x),
    'modes', (SELECT coalesce(json_agg(x ORDER BY x.n DESC, x.name), '[]') FROM (
      SELECT left(coalesce(props->>'mode', '?'), 40) AS name, count(*) AS n,
             count(*) FILTER (WHERE props->>'result' = 'win') AS win,
             count(*) FILTER (WHERE props->>'result' = 'loss') AS loss,
             count(*) FILTER (WHERE props->>'result' = 'draw') AS draw
      FROM e WHERE name = 'match_end' AND day > current_date - span GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 12) x)
  )) FROM r));
SQL
}

games=""
for pair in "$@"; do
  name="${pair%=*}" db="${pair##*=}"
  [[ "$db" =~ ^[a-z][a-z0-9_]*$ ]] || { echo "invalid database name '$db'" >&2; exit 2; }
  [[ "$name" =~ [\"\\] ]] && { echo "invalid name '$name'" >&2; exit 2; }
  # One unreachable database shows as an error on the page; the others are still written.
  if acc="$(accounts "$db")" && [ -n "$acc" ]; then
    ev=null
    if [ "$(run -d "$db" -c "SELECT to_regclass('public.${db}_events') IS NOT NULL")" = t ]; then
      ev="$(events "$db")" && [ -n "$ev" ] || ev=null
    fi
    item="{\"name\":\"$name\",\"ok\":true,\"accounts\":$acc,\"events\":$ev}"
  else
    item="{\"name\":\"$name\",\"ok\":false}"
  fi
  games="${games:+$games,}$item"
done
umask 022
printf '{"t":%s,"games":[%s]}\n' "$(date +%s)" "$games" > "$OUT.tmp"
mv "$OUT.tmp" "$OUT"
