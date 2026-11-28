import type { NextRequest } from "next/server";
import { dispatch } from "@/server/api/router";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type P = { params: Promise<{ path: string[] }> };
const handle = async (req: NextRequest, { params }: P) => dispatch(req, (await params).path);

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
