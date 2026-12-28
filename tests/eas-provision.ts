/**
 * ActiveSync devices must provision before anything else (MS-ASPROV; access/eas/server.ts answers 449 until then).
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

/** Sends the request with the device's policy key; on 449 provisions (phase 1 and 2) and sends it again. */
export async function withPolicyKey(req: Omit<EasRequest, "headers"> & { headers: Record<string, string> }): Promise<EasResponse> {
  const device = `${req.headers.authorization ?? ""}|${/DeviceId=([^&]*)/i.exec(req.query)?.[1] ?? ""}`;
  const send = () => handleEas({ ...req, headers: { get: (k: string) => (k.toLowerCase() === "x-ms-policykey" ? keys.get(device) ?? null : req.headers[k.toLowerCase()] ?? null) } });
  const r = await send();
  if (r.status !== 449) return r;
  keys.set(device, await provision(req.query, req.headers));
  return send();
}
