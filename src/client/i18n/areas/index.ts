/** Translations by area of the interface; each file exports { es, fr, de, pt, fil } for its own texts. */
import calendarStreams from "./calendar-streams";
import appsSmall from "./apps-small";
import adminShell from "./admin-shell";
import adminMigrationReports from "./admin-migration-reports";
import adminPoliciesSecurity from "./admin-policies-security";
import adminDirectory from "./admin-directory";
import features from "./features";
import fixesCalendar from "./fixes-calendar";
import fixesSync from "./fixes-sync";
import fixesMail from "./fixes-mail";
import fixesUi from "./fixes-ui";
import toolbar from "./toolbar";
import signatures from "./signatures";
import auditDec2026 from "./audit-dec-2026";
import uxMail from "./ux-mail";
import uxAdmin from "./ux-admin";
import uxCompose from "./ux-compose";
import r4Mail from "./r4-mail";
import r4Apps from "./r4-apps";
import r4Server from "./r4-server";
import r5Mail from "./r5-mail";
import r6Mail from "./r6-mail";
import r6Folders from "./r6-folders";
import r6Sig from "./r6-sig";
import chat from "./chat";
import zReader from "./z-reader";
import zChat from "./z-chat";
import zViews from "./z-views";
import r5Apps from "./r5-apps";
import r5Server from "./r5-server";
import folderSettings from "./folder-settings";
import mentions from "./mentions";

export type AreaCatalog = { es: Record<string, string>; fr: Record<string, string>; de: Record<string, string>; pt: Record<string, string>; fil: Record<string, string> };

export const AREAS: AreaCatalog[] = [calendarStreams, appsSmall, adminShell, adminMigrationReports, adminPoliciesSecurity, adminDirectory, features, fixesCalendar, fixesSync, fixesMail, fixesUi, toolbar, signatures, auditDec2026, uxMail, uxAdmin, uxCompose, r4Mail, r4Apps, r4Server, r5Mail, r5Apps, r5Server, folderSettings, mentions, r6Mail, r6Folders, r6Sig, chat, zReader, zChat, zViews];
