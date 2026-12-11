-- All-day events are stored as UTC midnights (ICS VALUE=DATE, mail apps and repeat expansion already use that).
-- The web calendar used to save them at local midnight in the event's time zone: move those to the UTC midnight
-- of the same local date, keep the same number of days, and move a series' skipped dates (exdates, ISO instants of
-- occurrence starts) the same way so they still match. A time zone Postgres doesn't know counts as UTC.
WITH fix AS (
  SELECT e.id,
    CASE WHEN EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z.name = e.timezone) THEN e.timezone ELSE 'UTC' END AS tz
  FROM events e
  WHERE e.all_day AND e.starts_at <> (date_trunc('day', e.starts_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
), moved AS (
  SELECT e.id,
    ((e.starts_at AT TIME ZONE f.tz)::date)::timestamp AT TIME ZONE 'UTC' AS new_start,
    greatest(1, round(extract(epoch FROM ((e.ends_at AT TIME ZONE f.tz) - (e.starts_at AT TIME ZONE f.tz))) / 86400.0))::int AS days,
    (SELECT coalesce(jsonb_agg(
        CASE WHEN x.v ~ '^\d{4}-\d{2}-\d{2}T'
          THEN to_jsonb(to_char(((((x.v)::timestamptz AT TIME ZONE f.tz)::date)::timestamp), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
          ELSE to_jsonb(x.v) END ORDER BY x.n), '[]'::jsonb)
      FROM jsonb_array_elements_text(e.exdates) WITH ORDINALITY AS x(v, n)) AS new_exdates
  FROM events e JOIN fix f ON f.id = e.id
)
UPDATE events e
SET starts_at = m.new_start,
    ends_at = m.new_start + make_interval(days => m.days),
    exdates = m.new_exdates
FROM moved m
WHERE e.id = m.id;
