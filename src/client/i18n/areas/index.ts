/** Translations by area of the interface; each file exports { es, fr, de, pt, fil } for its own texts. */
import calendarStreams from "./calendar-streams";
import appsSmall from "./apps-small";
import adminShell from "./admin-shell";
import adminMigrationReports from "./admin-migration-reports";
import adminPoliciesSecurity from "./admin-policies-security";
import adminDirectory from "./admin-directory";

export type AreaCatalog = { es: Record<string, string>; fr: Record<string, string>; de: Record<string, string>; pt: Record<string, string>; fil: Record<string, string> };

export const AREAS: AreaCatalog[] = [calendarStreams, appsSmall, adminShell, adminMigrationReports, adminPoliciesSecurity, adminDirectory];
