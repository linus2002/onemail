/**
 * Error messages from the server, in the interface language. The server writes English; most messages are fixed
 * text and are looked up as they are (the catalog has them). Messages with a value in them ("A group can have at
 * most 500 members") are matched against the patterns below, and the values are put back into the translation.
 *
 * Each pattern is also a catalog key (areas/r5-server.ts), written out here so the translation test finds it in
 * use. A message that matches nothing stays in English.
 */
import { t } from "../i18n";

/** "X not found" (platform/errors.ts notFound): one key per thing, so each language can phrase it naturally. */
export const NOT_FOUND = [
  "Message not found", "Domain not found", "Group not found", "User not found", "Calendar not found", "Post not found",
  "Mailbox not found", "Folder not found", "Attachment not found", "Member not found", "Logo not found", "Link not found",
  "Filter not found", "Tag not found", "Organization not found", "Key not found", "Invitation not found",
  "Booking page not found", "Signature template not found", "Shared folder not found", "Share not found",
  "Saved search not found", "Resource not found", "Quarantined message not found", "Proposal not found",
  "Passkey not found", "Note not found", "Messages not found", "Mail merge not found", "Image not found",
  "Forwarding address not found", "File not found", "Export not found", "Event not found", "Draft not found",
  "Directory settings not found", "Conversation not found", "Contact not found", "Bookmark not found",
  "Webhook not found", "Trusted authority not found", "Template not found", "Task not found", "Snapshot not found",
  "Single sign-on settings not found", "Signature not found", "Shared mailbox not found", "Shared collection not found",
  "Search not found", "Role not found", "Retention rule not found", "Preserved message not found", "Policy not found",
  "Photo not found", "Parent task not found", "Original message not found", "Migration not found",
  "Mail policy not found", "Legal hold not found", "Import not found", "Held message not found",
  "External account not found", "Entry not found", "Deleted user not found", "Contacts not found",
  "Confidential message not found", "Comment not found", "Certificate not found", "Case not found", "Blob not found",
  "Auto-archive rule not found", "Alias not found", "Address not found", "Action not found", "Account not found",
  "Device not found", "Snippet not found", "Report not found", "Booking not found",
] as const;

/** Server messages built from a few fixed variants (matched as they are). */
export const FIXED = [
  // Settings and apps managed by the administrator, organization mail rules (mail/managed-settings.ts, mail/org-mail-rules.ts).
  "This setting is managed by your administrator",
  "This app is turned off for your account by your administrator",
  "Message refused by the organization's mail policy",
  "Only the super administrator can sign out another administrator",
  "Only the super administrator can manage the devices of another administrator",
  "Only the super administrator can require a new password from another administrator",
  "Changing a group's mail policy needs the Mail policies admin permission",
  "Changing a group's two-factor requirement needs the Security policies admin permission",
  "Changing a group's spam threshold needs the Spam control admin permission",
  "Your organization does not allow access from this network. Contact your administrator.",
  "Outgoing mail is paused by the server; your administrator has been told.",
  "Sending stopped before it finished. Try sending it again.",
  "This message is already being sent or was sent",
  // Sending and the Outbox, eighth audit (mail/compose-service.ts, jobs/handlers.ts, mail/sending-alerts.ts).
  "This message is still being processed. Try sending it again in a moment.",
  "It couldn't be signed or encrypted. Check your certificates and keys in Settings, then send it again.",
  "Something went wrong while sending it. Try sending it again.",
  "Couldn't send a message with no subject",
  "Mail can't be sent: the sending service (worker) isn't running",
  "Outgoing mail is paused: the server's relay settings are incomplete",
  "Check Admin console → Status for details.",
  // Ninth audit (mail/sending-alerts.ts): the server's relay refusing its login or sender.
  "Outgoing mail is paused: the mail relay refused the server's login or sender address",
  "Check the relay user name and password (SMTP_RELAY_USER, SMTP_RELAY_PASS) and which sender addresses the relay allows. Held mail is tried again every few minutes.",
  "Many previews are being prepared right now. Try again in a moment.",
  "This list's position marker isn't valid. Load the list again.",
  // Ninth audit, admin console (mail/journal.ts, admin/admin.ts, directory/sync.ts, admin/security.ts, admin/roles.ts,
  // admin/migration.ts, admin/backups.ts, mail/sender-active.ts).
  "Only the super admin (or an admin role with eDiscovery) can choose where journaled mail goes",
  "Only the super admin can manage an invitation that gives eDiscovery access",
  "Use ldaps:// or turn on StartTLS: without encryption, passwords would cross the network in clear text",
  "Enter the service account's password again: it's needed whenever the server, the service account or StartTLS changes",
  "Only the super admin can change the allowed IP addresses",
  "Couldn't connect to the server. Check the server name, port and security setting.",
  "Only the super admin can restore an administrator",
  "It wasn't sent because the account that sent it is suspended or deleted.",
  // Tenth audit, admin console (admin/roles.ts, org/provisioning.ts, directory/sync.ts, mail/sender-active.ts).
  "Only the super admin can manage someone whose admin role includes access you don't have",
  "A role limited to some domains or groups can only include Users and Reports: the other areas act on the whole organization",
  "Verify this domain (Admin console → Domains) before adding people, groups or addresses on it",
  "The directory connection isn't encrypted (ldap:// without StartTLS), which this server no longer allows: passwords would cross the network in clear text. Switch to ldaps:// or turn on StartTLS in Admin console → Directory sync.",
  "It wasn't sent because the person who sent it can no longer send from this mailbox.",
  // Tenth audit (mail/sending-alerts.ts, admin/status.ts): organizations are told only that the server holds their mail.
  "Outgoing mail is temporarily held by the server; the server operator has been notified",
  "Held mail is sent automatically once the server can send again. Nothing needs to be changed in your organization.",
  // Text snippets and "Download all" (mail/snippets.ts, mail/ai-compose-routes.ts).
  "Snippets need an organization account",
  "Use letters, digits, - _ or . in a snippet's name (no spaces), at most 40 characters",
  "Write the snippet's text first",
  "There's already a snippet with this name",
  "Managing shared snippets needs the Mail policies admin permission",
  "This message has no attachments to download",
  "These attachments are too large to download together. Download them one at a time.",
  // Group spaces in Streams (apps/group-spaces.ts, apps/streams.ts).
  "Give the task a title",
  "Tasks can only be assigned to members of the group",
  "Only the person who added it or a moderator can delete this",
  "Only the person who added this event or a moderator can change it",
  "Activity entries can't be edited",
  "Title is required",
  "End must be after start",
  "Invalid recurrence rule",
  "Unknown time zone",
  // Admin console → Mail log (admin/mail-log.ts).
  "Check the search: a date or a filter isn't valid",
  // Personal mailbox delegation (mail/delegation.ts).
  "Your organization doesn't allow people to delegate their mailbox",
  "Only your own personal mailbox can be delegated",
  "Choose an active colleague in your organization",
  "This is your own mailbox",
  "Sending for you needs Read and organize access",
  "An administrator gave this person access to your mailbox. Ask your administrator to change it.",
  // Migration from other providers and accounts people fetch from (migration/oauth.ts, admin/migration.ts, mail/external-sync.ts).
  "Enter the password (or app password) for each account",
  "This account signs in with the provider, not a password",
  "Add the account and sign in for it, then test it",
  "Enter the password",
  "Add the Google service account key under Sign-in apps first",
  "Application access needs the Microsoft tenant ID, client ID and secret under Sign-in apps first",
  "This migration signs in with passwords",
  "Enter the client ID as shown by the provider",
  "Enter the tenant ID (a GUID) or the organization's domain",
  "Service account keys are for Google",
  "This account doesn't sign in on its own",
  "The account signed in isn't the one listed",
  "The service account key must be the JSON file downloaded from Google Cloud",
  "This isn't a service account key (type must be service_account)",
  "The key has no client_email",
  "The key has no private_key",
  "The sign-in has expired or was revoked. Sign in again.",
  "The provider rejected the organization's sign-in app. Check its client ID and secret.",
  "The provider didn't allow access to the mailbox. Check the app's permissions and admin consent.",
  "The provider's sign-in service didn't answer. Try again later.",
  "The provider didn't allow lasting access. Sign in again and accept all the requested permissions.",
  "Add the Google service account key under Migration → Sign-in apps.",
  "Application access needs the Microsoft tenant ID and a client secret under Migration → Sign-in apps.",
  "The Google service account key couldn't be used. Upload the key file again.",
  "This account hasn't signed in yet.",
  "This account hasn't signed in yet. Choose Sign in for it, then start it again.",
  "The server didn't accept the sign-in for this mailbox",
  "Choose your Inbox, Archive or one of your own folders",
  "A one-time import needs mail to copy: choose all mail or the last 30 days",
  "This account signs in with the provider. Choose Sign in again.",
  "Sign in again first",
  "Your organization doesn't allow importing from this provider",
  "This account signs in with a password",
  "The provider didn't say which account signed in",
  "Your organization turned off importing from this provider",
  "The sign-in for this account has expired or was revoked. Choose Sign in again to resume.",
  "The sign-in app for this provider was removed",
] as const;

/**
 * Messages with values. {name} stands for any text; the more specific patterns come first. A value named
 * {message} is itself a server message and is translated too.
 */
export const PATTERNS = [
  "{name}: deliver to an address on one of your organization's domains",
  "{message} ({n} tries left)",
  "{message} ({n} try left)",
  "You can have at most {n} app passwords. Revoke one you no longer use.",
  "You can have at most {n} snippets. Delete one you no longer use.",
  "You can't send as {address}",
  "{address} is already in use or has a pending invitation",
  "{domain} is an alias of {target}. Add the address on {target} instead.",
  "Remove the domain aliases that point here first: {names}",
  "{domain} is itself a domain alias. Choose the domain it points to.",
  "Other domains are aliases of {domain}. Aliases can't point at an alias.",
  "{domain} can't become an alias: {reason}",
  "Exports are limited to {max} messages. This search matches {n}; narrow it, or split it into several searches.",
  "A user can have at most {n} aliases",
  "A group can have at most {n} members",
  "A migration can have at most {n} accounts",
  "An organization can have at most {n} policies",
  "{value} is already on the allowed list",
  "{value} is already on the blocked list",
  "Spam control lists can hold at most {n} entries",
  "Reports can only be sent to people in your organization: {addresses}",
  "Rules cannot delete mail sooner than the minimum retention period of {n} days",
  "The rule \"{name}\" deletes mail after {n} days. Lengthen or turn it off first.",
  "An organization can have at most {n} retention rules",
  "Your current IP address ({ip}) is not in the allowed list. Add it first, or you would lose access.",
  "A shared mailbox can have at most {n} members",
  "Type {address} to confirm",
  "Your organization keeps mail for at least {n} days; this mailbox still has mail inside that period",
  "Creating accounts works for up to {max} people at a time. This file has {n}; split it into smaller files.",
  "Inviting works for up to {max} people at a time. This file has {n}; split it into smaller files.",
  "Attachments are limited to {n} MB",
  "At most {n} messages per upload",
  "You can have at most {n} API tokens. Revoke one you no longer use.",
  "Files are limited to {n} MB",
  "A collection can be shared with at most {n} people",
  "Bookmarks you add here stay in \"{collection}\" or a collection inside it",
  "A note can be shared with at most {n} people",
  "{name} is already booked at that time ({time} UTC). Choose another time or another room.",
  "You can be signed in to at most {n} accounts at once. Sign out of one first.",
  "You can add up to {n} passkeys and security keys",
  "{integration} is turned off for your organization",
  "Choose a password you have not used for your last {n} passwords",
  "Choose a password you have not used for your last {n} password",
  "Your organization does not allow access from this network ({ip}). Contact your administrator.",
  "Couldn't reach the directory: {reason}",
  "At most {n} SCIM tokens",
  "The directory returned more than {n} users. Narrow the filter or base DN.",
  "The AI service refused the request (HTTP {status}).",
  "Mail in {folder} can't be auto-archived",
  "At most {n} auto-archive rules",
  "This logo can't be used for BIMI. {problems}",
  "A message can have at most {n} recipients",
  "Invalid address: {addresses}",
  "You have no OpenPGP key for {address}. Create or import one in Settings → Encryption.",
  "Can't encrypt: no OpenPGP key for {addresses}.",
  "You have no valid S/MIME certificate for {address}. Import one in Settings → S/MIME.",
  "Can't encrypt: no certificate for {addresses}. They need to send you a signed message first.",
  "An outgoing filter adds {address}, which your organization's mail policy does not allow sending to",
  "You can forward up to {n} messages as attachments at once",
  "Messages forwarded as attachments can total at most {n} MB",
  "You can connect up to {n} accounts",
  "{name} can already open this whole mailbox",
  "A folder can be shared with at most {n} people",
  "You can forward to at most {n} addresses",
  "{address} is in your organization: add the person as a member instead",
  "{group} already includes {other}, so it can't go inside it",
  "Your organization's mail policy does not allow sending this type of file: {types}",
  "The upload isn't complete yet ({size} of {total} bytes)",
  "This file contains a virus ({virus}) and can't be sent",
  "A mail merge file can have at most {n} columns",
  "A mail merge can have at most {n} recipients",
  "You already have a key for {addresses}",
  "This key is also for {addresses}, which isn't one of your addresses",
  "Verify {domain} in Admin console → Domains before sending to outside addresses. Until then you can send to people in your organization.",
  "Your organization's mail policy allows at most {n} recipients per message",
  "Your organization's mail policy allows at most {n} recipient per message",
  "Your organization's mail policy does not allow sending to {addresses} and {n} more",
  "Your organization's mail policy does not allow sending to {addresses}",
  "Attachments can be at most {n} MB in total under your organization's mail policy",
  "You have reached your sending limit of {n} messages per hour. Try again later.",
  "You have reached your sending limit of {n} messages per day. Try again tomorrow.",
  "This message can't be sent: {reason}, which your organization's content rule \"{rule}\" doesn't allow",
  "Messages can only be recalled within {n} hours of sending",
  "{domain} is warming up its sending reputation: it can send to {cap} outside recipients today and has used {used}. Try again tomorrow, when the limit doubles.",
  "Your organization keeps mail for {days} days, so this message cannot be permanently deleted yet",
  "Your organization keeps mail for {days} days, so these messages cannot be permanently deleted yet",
  "Your organization keeps mail for {days} days, so {n} of these messages cannot be permanently deleted yet",
  "You can keep up to {n} saved searches. Remove one first.",
  "Addresses on {domain} are managed by its administrator. Ask them to add it as an email alias.",
  "You can add up to {n} addresses",
  "This certificate is also for {addresses}, which isn't one of your addresses",
  "This certificate is also for {addresses}, which aren't your addresses",
  "This certificate expired on {date}",
  "The list's server didn't answer ({error})",
  "The list's server refused the request (HTTP {status}). Try again later",
  "The server {host} could not be found",
  "Couldn't find the server {host}",
  "You can have at most {n} webhooks",
  "\"{file}\" contains a virus and can't be opened or downloaded",
  "\"{file}\" contains a virus ({virus}) and can't be attached",
  // Chat mentions (chat/service.ts mentionTitle), the most specific first.
  "{name} mentioned you in a direct chat",
  "{name} mentioned you in a group chat",
  "{name} mentioned you in #{channel}",
  "{name} mentioned you in {group}",
  // A message that couldn't be sent (jobs/handlers.ts returnToDrafts): the notification's title and body.
  "Couldn't send \"{subject}\"",
  "It is back in Drafts. {message} Details: {detail}",
  "It is back in Drafts. {message}",
  // Ninth audit, admin console: notifications to the super admin (admin/super-alert.ts) and claiming a domain
  // (admin/domain-dns.ts). The longer "Changed by" texts come before the short one.
  "Journaling now sends a copy of the organization's mail to {address}",
  "Journaling was turned off (it sent copies to {address})",
  "Directory sync now uses the server {url}",
  "Changed by {name}. If you didn't expect this, turn journaling off in Admin console → Retention.",
  "Changed by {name}. People's passwords are checked against this server. If you didn't expect this, review Admin console → Directory sync.",
  "Changed by {name}. These settings decide who gets an account and which accounts the directory controls. If you didn't expect this, review Admin console → Directory sync.",
  "Changed by {name}.",
  "Another organization added {domain} but hasn't verified it. To claim it, publish a TXT record on {domain} with the value {token}, then add the domain again.",
  // Tenth audit: claiming a domain at sign-up (admin/domain-dns.ts) and the super admin's notifications
  // (admin/super-alert.ts).
  "Another organization added {domain} but hasn't verified it. To claim it, publish a TXT record on {domain} with the value {token}, then sign up again with the same address and password.",
  "Directory sync settings were changed: {changes}",
  "Another organization proved it owns {domain} and took it over",
  "Your organization never verified {domain}. Its addresses, including people's sign-in addresses, were moved to {placeholder} (same names before the @). Review Admin console → Domains.",
  // The relay's own answer after the administrators' note (mail/sending-alerts.ts relayRefusedBody).
  "{message} The relay answered: {detail}",
  // Personal mailbox delegation (mail/delegation.ts): its limit, and the delegate's notifications.
  "You can delegate your mailbox to at most {n} people",
  "{name} gave you access to their mailbox {address}",
  "{name} changed your access to their mailbox {address}",
  "{name} removed your access to their mailbox {address}",
  "An administrator removed your access to the mailbox {address}",
  // Migration from other providers (migration/oauth.ts, admin/migration.ts, mail/external-sync.ts).
  "The organization's {provider} sign-in app isn't set up. Set it up under Migration → Sign-in apps.",
  "The organization's {provider} sign-in app isn't set up",
  "Set up the organization's {provider} sign-in app under Sign-in apps first",
  "Couldn't fetch mail: {message}. Trying again in {n} minutes.",
  // Phishing reports and room approvals (mail/phishing-reports.ts, apps/resource-approvals.ts, apps/event-attachments.ts).
  "{who} reported a message as phishing: {subject}",
  "Booking request for {resource}: {title}",
  "{resource} was approved for {title}",
  "{resource} was declined for {title}",
  "An event can have at most {n} files",
] as const;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const compiled = PATTERNS.map((key) => {
  const names: string[] = [];
  const source = key.split(/(\{\w+\})/).map((part) => {
    const m = /^\{(\w+)\}$/.exec(part);
    if (!m) return escape(part);
    names.push(m[1]!);
    return "([\\s\\S]+?)";
  }).join("");
  return { key, names, re: new RegExp(`^${source}$`) };
});

/** A server message in the interface language (English when there's no translation for it). */
export function translateServerMessage(message: string, depth = 0): string {
  const exact = t(message);
  if (exact !== message || depth > 1) return exact;
  for (const c of compiled) {
    const m = c.re.exec(message);
    if (!m) continue;
    const vars: Record<string, string> = {};
    c.names.forEach((name, i) => {
      // The same name twice ("on {target} … on {target}") must be the same text, or this isn't the pattern.
      const value = m[i + 1]!;
      if (name in vars && vars[name] !== (name === "message" ? translateServerMessage(value, depth + 1) : value)) vars.__mismatch = "1";
      vars[name] = name === "message" ? translateServerMessage(value, depth + 1) : value;
    });
    if (vars.__mismatch) continue;
    return t(c.key, vars);
  }
  return message;
}
