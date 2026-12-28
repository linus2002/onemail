/**
 * ActiveSync devices must provision before anything else (MS-ASPROV; access/eas/server.ts answers 449 until then for
 * protocol 12.1, and for 14.x HTTP 200 with the command's Status 142 / 143 / 144).
 * Test helpers call `withPolicyKey` to send their request with the device's key, provisioning first when needed.
 */
import { handleEas, type EasRequest, type EasResponse } from "@/server/access/eas/server";
import { child, decode, el, encode, textOf } from "@/server/access/eas/wbxml";

const keys = new Map<string, string>();

async function provision(query: string, headers: Record<string, string>): Promise<string> {
  const q = query.replace(/Cmd=[^&]*/i, "Cmd=Provision");
  const send = async (doc: ReturnType<typeof el>) => {
    const r = await handleEas({ method: "POST", query: q, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null }, body: encode(doc), ip: "127.0.0.1" });
    const policy = child(child(decode(r.body!), "Provision:Policies"), "Provision:Policy");
    return textOf(policy, "Provision:PolicyKey")!;
  };
  const temp = await send(el("Provision:Provision", [el("Provision:Policies", [el("Provision:Policy", [el("Provision:PolicyType", "MS-EAS-Provisioning-WBXML")])])]));
  return send(el("Provision:Provision", [el("Provision:Policies", [el("Provision:Policy", [el("Provision:PolicyType", "MS-EAS-Provisioning-WBXML"), el("Provision:PolicyKey", temp), el("Provision:Status", 1)])])]));
}

/** Protocol 14's "provision first": the command's own element with Status 140, 142, 143 or 144. */
function mustProvision(r: EasResponse): boolean {
  if (r.status === 449) return true;
  if (r.status !== 200 || !r.body?.length || !/wbxml/i.test(r.headers["Content-Type"] ?? "")) return false;
  let root;
  try { root = decode(r.body); } catch { return false; }
  const status = root?.children?.find((c) => /:Status$/.test(c.tag))?.text;
  return status === "140" || status === "142" || status === "143" || status === "144";
}

/** Sends the request with the device's policy key; when told to provision, provisions (phase 1 and 2) and sends it again. */
export async function withPolicyKey(req: Omit<EasRequest, "headers"> & { headers: Record<string, string> }): Promise<EasResponse> {
  const device = `${req.headers.authorization ?? ""}|${/DeviceId=([^&]*)/i.exec(req.query)?.[1] ?? ""}`;
  const send = () => handleEas({ ...req, headers: { get: (k: string) => (k.toLowerCase() === "x-ms-policykey" ? keys.get(device) ?? null : req.headers[k.toLowerCase()] ?? null) } });
  const r = await send();
  if (!mustProvision(r)) return r;
  keys.set(device, await provision(req.query, req.headers));
  return send();
}
