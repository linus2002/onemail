-- Repeat rules now honour WKST (the day weeks start on), with RFC 5545's default of Monday. Until now every weekly
-- rule was repeated with Sunday-start weeks, which only makes a difference for "every n weeks" (INTERVAL 2 or more)
-- on several days. Rules written by the web calendar and by phones (ActiveSync, whose weeks start on Sunday) name no
-- WKST and meant Sunday: say so, so their dates stay where they are. Rules a CalDAV device sent (its text kept in
-- dav_raw) follow the standard from now on, like the device itself.
UPDATE events SET rrule = rrule || ';WKST=SU'
WHERE dav_raw IS NULL
  AND rrule ~* '(^|;)FREQ=WEEKLY(;|$)'
  AND rrule !~* '(^|;)WKST='
  AND rrule ~* '(^|;)INTERVAL=([2-9]|[1-9][0-9]+)(;|$)'
  AND rrule ~* '(^|;)BYDAY=[^;]*,';
