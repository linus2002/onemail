-- Week starts for "every n weeks" rules, completing 0097. Repeat rules honour WKST (RFC 5545's default, Monday);
-- until round 4 every weekly rule was repeated with Sunday-start weeks. 0097 pinned WKST=SU on rules with several
-- days only, but one day matters too when the series starts on another weekday ("every 2 weeks on Sunday" starting
-- on a Wednesday moves by a week). Pinned here, so their dates stay where they were:
--  * rules Relaymail wrote (the web calendar and phones: UID "<uuid>@relaymail") that no device text is served for;
--  * any rule whose device text is no longer what we serve (dav_raw_version behind dav_version: the rule was last
--    shown from Relaymail's own text, repeated with Sunday weeks).
-- Imported files and invitations from elsewhere (other UIDs, served by no device text) name their own WKST or
-- meant Monday, and are left to the standard. (0097 pinned some of those with several days to Sunday as well; a
-- file's own trailing ";WKST=SU" can't be told from that one, so they are left as they are: unchanged dates.)
-- Updating a row bumps its dav_version and logs the change (triggers), so CalDAV devices fetch the pinned rule.
UPDATE events SET rrule = rrule || ';WKST=SU'
WHERE rrule ~* '(^|;)FREQ=WEEKLY(;|$)'
  AND rrule !~* '(^|;)WKST='
  AND rrule ~* '(^|;)INTERVAL=([2-9]|[1-9][0-9]+)(;|$)'
  AND rrule ~* '(^|;)BYDAY=[^;]'
  AND ((dav_raw IS NULL AND uid LIKE '%@relaymail')
    OR (dav_raw IS NOT NULL AND dav_raw_version IS DISTINCT FROM dav_version));
