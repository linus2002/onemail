/**
 * WBXML as Exchange ActiveSync uses it (MS-ASWBXML): WBXML 1.3, UTF-8, no string table, tags from the code
 * pages below. Elements are { tag: "Page:Name", children | text | opaque }. Unknown tags decode as
 * "Page:0xNN" so a request with something new still parses.
 */

export type WNode = { tag: string; children?: WNode[]; text?: string; opaque?: Buffer };

const PAGES: [string, string[]][] = [
  ["AirSync", ["Sync", "Responses", "Add", "Change", "Delete", "Fetch", "SyncKey", "ClientId", "ServerId", "Status", "Collection", "Class", "Version", "CollectionId", "GetChanges", "MoreAvailable", "WindowSize", "Commands", "Options", "FilterType", "Truncation", "RtfTruncation", "Conflict", "Collections", "ApplicationData", "DeletesAsMoves", "NotifyGUID", "Supported", "SoftDelete", "MIMESupport", "MIMETruncation", "Wait", "Limit", "Partial", "ConversationMode", "MaxItems", "HeartbeatInterval"]],
  ["Contacts", ["Anniversary", "AssistantName", "AssistantPhoneNumber", "Birthday", "Body", "BodySize", "BodyTruncated", "Business2PhoneNumber", "BusinessAddressCity", "BusinessAddressCountry", "BusinessAddressPostalCode", "BusinessAddressState", "BusinessAddressStreet", "BusinessFaxNumber", "BusinessPhoneNumber", "CarPhoneNumber", "Categories", "Category", "Children", "Child", "CompanyName", "Department", "Email1Address", "Email2Address", "Email3Address", "FileAs", "FirstName", "Home2PhoneNumber", "HomeAddressCity", "HomeAddressCountry", "HomeAddressPostalCode", "HomeAddressState", "HomeAddressStreet", "HomeFaxNumber", "HomePhoneNumber", "JobTitle", "LastName", "MiddleName", "MobilePhoneNumber", "OfficeLocation", "OtherAddressCity", "OtherAddressCountry", "OtherAddressPostalCode", "OtherAddressState", "OtherAddressStreet", "PagerNumber", "RadioPhoneNumber", "Spouse", "Suffix", "Title", "WebPage", "YomiCompanyName", "YomiFirstName", "YomiLastName", "CompressedRTF", "Picture", "Alias", "WeightedRank"]],
  ["Email", ["Attachment", "Attachments", "AttName", "AttSize", "Att0Id", "AttMethod", "AttRemoved", "Body", "BodySize", "BodyTruncated", "DateReceived", "DisplayName", "DisplayTo", "Importance", "MessageClass", "Subject", "Read", "To", "Cc", "From", "ReplyTo", "AllDayEvent", "Categories", "Category", "DTStamp", "EndTime", "InstanceType", "BusyStatus", "Location", "MeetingRequest", "Organizer", "RecurrenceId", "Reminder", "ResponseRequested", "Recurrences", "Recurrence", "Recurrence_Type", "Recurrence_Until", "Recurrence_Occurrences", "Recurrence_Interval", "Recurrence_DayOfWeek", "Recurrence_DayOfMonth", "Recurrence_WeekOfMonth", "Recurrence_MonthOfYear", "StartTime", "Sensitivity", "TimeZone", "GlobalObjId", "ThreadTopic", "MIMEData", "MIMETruncated", "MIMESize", "InternetCPID", "Flag", "FlagStatus", "ContentClass", "FlagType", "CompleteTime", "DisallowNewTimeProposal"]],
  ["AirNotify", []],
  ["Calendar", ["TimeZone", "AllDayEvent", "Attendees", "Attendee", "Email", "Name", "Body", "BodyTruncated", "BusyStatus", "Categories", "Category", "CompressedRTF", "DtStamp", "EndTime", "Exception", "Exceptions", "Deleted", "ExceptionStartTime", "Location", "MeetingStatus", "OrganizerEmail", "OrganizerName", "Recurrence", "Type", "Until", "Occurrences", "Interval", "DayOfWeek", "DayOfMonth", "WeekOfMonth", "MonthOfYear", "Reminder", "Sensitivity", "Subject", "StartTime", "UID", "AttendeeStatus", "AttendeeType"]],
  ["Move", ["MoveItems", "Move", "SrcMsgId", "SrcFldId", "DstFldId", "Response", "Status", "DstMsgId"]],
  ["GetItemEstimate", ["GetItemEstimate", "Version", "Collections", "Collection", "Class", "CollectionId", "DateTime", "Estimate", "Response", "Status"]],
  ["FolderHierarchy", ["Folders", "Folder", "DisplayName", "ServerId", "ParentId", "Type", "Response", "Status", "ContentClass", "Changes", "Add", "Delete", "Update", "SyncKey", "FolderCreate", "FolderDelete", "FolderUpdate", "FolderSync", "Count"]],
  ["MeetingResponse", ["CalendarId", "CollectionId", "MeetingResponse", "RequestId", "Request", "Result", "Status", "UserResponse", "Version", "InstanceId"]],
  ["Tasks", []],
  ["ResolveRecipients", []],
  ["ValidateCert", []],
  ["Contacts2", ["CustomerId", "GovernmentId", "IMAddress", "IMAddress2", "IMAddress3", "ManagerName", "CompanyMainPhone", "AccountName", "NickName", "MMS"]],
  ["Ping", ["Ping", "AutdState", "Status", "HeartbeatInterval", "Folders", "Folder", "Id", "Class", "MaxFolders"]],
  ["Provision", ["Provision", "Policies", "Policy", "PolicyType", "PolicyKey", "Data", "Status", "RemoteWipe", "EASProvisionDoc", "DevicePasswordEnabled", "AlphanumericDevicePasswordRequired", "RequireStorageCardEncryption", "PasswordRecoveryEnabled", "DocumentBrowseEnabled", "AttachmentsEnabled", "MinDevicePasswordLength", "MaxInactivityTimeDeviceLock", "MaxDevicePasswordFailedAttempts", "MaxAttachmentSize", "AllowSimpleDevicePassword", "DevicePasswordExpiration", "DevicePasswordHistory"]],
  ["Search", ["Search", "Stores", "Store", "Name", "Query", "Options", "Range", "Status", "Response", "Result", "Properties", "Total", "EqualTo", "Value", "And", "Or", "FreeText", "SubstringOp", "DeepTraversal", "LongId", "RebuildResults", "LessThan", "GreaterThan", "Schema", "Supported", "UserName", "Password", "ConversationId", "Picture", "MaxSize", "MaxPictures"]],
  ["GAL", ["DisplayName", "Phone", "Office", "Title", "Company", "Alias", "FirstName", "LastName", "HomePhone", "MobilePhone", "EmailAddress", "Picture", "Status", "Data"]],
  ["AirSyncBase", ["BodyPreference", "Type", "TruncationSize", "AllOrNone", "Reserved", "Body", "Data", "EstimatedDataSize", "Truncated", "Attachments", "Attachment", "DisplayName", "FileReference", "Method", "ContentId", "ContentLocation", "IsInline", "NativeBodyType", "ContentType", "Preview", "BodyPartPreference", "BodyPart", "Status"]],
  ["Settings", ["Settings", "Status", "Get", "Set", "Oof", "OofState", "StartTime", "EndTime", "OofMessage", "AppliesToInternal", "AppliesToExternalKnown", "AppliesToExternalUnknown", "Enabled", "ReplyMessage", "BodyType", "DevicePassword", "Password", "DeviceInformation", "Model", "IMEI", "FriendlyName", "OS", "OSLanguage", "PhoneNumber", "UserInformation", "EmailAddresses", "SmtpAddress", "UserAgent", "EnableOutboundSMS", "MobileOperator", "PrimarySmtpAddress", "Accounts", "Account", "AccountId", "AccountName", "UserDisplayName", "SendDisabled", "Unused", "RightsManagementInformation"]],
  ["DocumentLibrary", []],
  ["ItemOperations", ["ItemOperations", "Fetch", "Store", "Options", "Range", "Total", "Properties", "Data", "Status", "Response", "Version", "Schema", "Part", "EmptyFolderContents", "DeleteSubFolders", "UserName", "Password", "Move", "DstFldId", "ConversationId", "MoveAlways"]],
  ["ComposeMail", ["SendMail", "SmartForward", "SmartReply", "SaveInSentItems", "ReplaceMime", "Unused", "Source", "FolderId", "ItemId", "LongId", "InstanceId", "Mime", "ClientId", "Status", "AccountId"]],
  ["Email2", ["UmCallerID", "UmUserNotes", "UmAttDuration", "UmAttOrder", "ConversationId", "ConversationIndex", "LastVerbExecuted", "LastVerbExecutionTime", "ReceivedAsBcc", "Sender", "CalendarType", "IsLeapMonth", "AccountId", "FirstDayOfWeek", "MeetingMessageType"]],
];

// Tokens start at 0x05 on every page.
const byName = new Map<string, [number, number]>();
const byToken = new Map<string, string>();
PAGES.forEach(([page, tags], p) => tags.forEach((t, i) => {
  byName.set(`${page}:${t}`, [p, 0x05 + i]);
  byToken.set(`${p}:${0x05 + i}`, `${page}:${t}`);
}));

const SWITCH_PAGE = 0x00, END = 0x01, STR_I = 0x03, OPAQUE = 0xc3, CONTENT = 0x40;

function mbUint(n: number): number[] {
  const out = [n & 0x7f];
  for (n >>>= 7; n > 0; n >>>= 7) out.unshift(0x80 | (n & 0x7f));
  return out;
}

export function encode(root: WNode): Buffer {
  const out: Buffer[] = [Buffer.from([0x03, 0x01, 0x6a, 0x00])];
  let page = 0;
  const walk = (n: WNode) => {
    const code = byName.get(n.tag);
    if (!code) throw new Error(`WBXML: unknown tag ${n.tag}`);
    if (code[0] !== page) { out.push(Buffer.from([SWITCH_PAGE, code[0]])); page = code[0]; }
    const hasContent = Boolean(n.children?.length) || n.text !== undefined || n.opaque !== undefined;
    out.push(Buffer.from([code[1] | (hasContent ? CONTENT : 0)]));
    if (!hasContent) return;
    if (n.text !== undefined) out.push(Buffer.from([STR_I]), Buffer.from(n.text.replace(/\0/g, ""), "utf8"), Buffer.from([0]));
    if (n.opaque !== undefined) out.push(Buffer.from([OPAQUE, ...mbUint(n.opaque.length)]), n.opaque);
    for (const c of n.children ?? []) walk(c);
    out.push(Buffer.from([END]));
  };
  walk(root);
  return Buffer.concat(out);
}

export function decode(buf: Buffer): WNode | null {
  if (buf.length < 4) return null;
  let i = 0;
  const byte = () => { if (i >= buf.length) throw new Error("WBXML: unexpected end"); return buf[i++]!; };
  const uint = () => { let n = 0, b: number, guard = 0; do { b = byte(); n = n * 128 + (b & 0x7f); if (++guard > 5) throw new Error("WBXML: bad length"); } while (b & 0x80); return n; };
  byte(); // version
  if (uint() !== 0x01 && buf[1] === 0) uint(); // public id (0 = string table index follows)
  uint(); // charset (UTF-8 assumed)
  const tableLength = uint(); // string table: not used by ActiveSync
  i += tableLength;
  let page = 0;
  const parse = (): WNode | null => {
    for (;;) {
      if (i >= buf.length) return null;
      const t = byte();
      if (t === SWITCH_PAGE) { page = byte(); continue; }
      if (t === END) return null;
      const name = byToken.get(`${page}:${t & 0x3f}`) ?? `${PAGES[page]?.[0] ?? page}:0x${(t & 0x3f).toString(16)}`;
      if (t & 0x80) throw new Error("WBXML: attributes aren't used by ActiveSync");
      const node: WNode = { tag: name };
      if (!(t & CONTENT)) return node;
      const children: WNode[] = [];
      for (;;) {
        if (i >= buf.length) throw new Error("WBXML: unexpected end");
        const c = buf[i]!;
        if (c === END) { i++; break; }
        if (c === STR_I) {
          i++;
          const start = i;
          while (i < buf.length && buf[i] !== 0) i++;
          node.text = (node.text ?? "") + buf.subarray(start, i).toString("utf8");
          i++;
        } else if (c === OPAQUE) {
          i++;
          const len = uint();
          node.opaque = buf.subarray(i, i + len);
          i += len;
        } else if (c === SWITCH_PAGE) { i++; page = byte(); }
        else { const child = parse(); if (child) children.push(child); }
      }
      if (children.length) node.children = children;
      return node;
    }
  };
  return parse();
}

// ---------------------------------------------------------------- building and reading trees

/** el("AirSync:Status", "1"), el("AirSync:Sync", [children]), el("Email:MIMEData", buffer) */
export function el(tag: string, content?: string | number | Buffer | (WNode | null | undefined | false)[]): WNode {
  if (content === undefined) return { tag };
  if (Buffer.isBuffer(content)) return { tag, opaque: content };
  if (Array.isArray(content)) return { tag, children: content.filter((c): c is WNode => Boolean(c)) };
  return { tag, text: String(content) };
}
/** el() only when there's a value. */
export const opt = (tag: string, v: string | number | null | undefined) => (v === null || v === undefined || v === "" ? null : el(tag, v));

export const child = (n: WNode | null | undefined, tag: string) => n?.children?.find((c) => c.tag === tag);
export const kids = (n: WNode | null | undefined, tag: string) => n?.children?.filter((c) => c.tag === tag) ?? [];
export const textOf = (n: WNode | null | undefined, tag: string) => { const c = child(n, tag); return c ? (c.text ?? c.opaque?.toString("utf8") ?? "") : undefined; };
export const bytesOf = (n: WNode | null | undefined, tag: string) => { const c = child(n, tag); return c ? (c.opaque ?? Buffer.from(c.text ?? "", "utf8")) : undefined; };
