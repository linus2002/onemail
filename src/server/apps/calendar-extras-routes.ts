/**
 * Calendar extras: files on events (event-attachments.ts) and room approvals (resource-approvals.ts).
 * Registered with the other app routes (routes.ts).
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { notFound } from "../platform/errors";
import type { RouteRegistrar } from "../api/router";
import { calendarAccess } from "./calendar-sharing";
import { downloadEventFile, eventFiles } from "./event-attachments";
import { bookingStates, decideBooking, listApprovals } from "./resource-approvals";

const uuid = z.string().uuid();

export function registerCalendarExtrasRoutes(route: RouteRegistrar) {
  // An event's files and its rooms' approval state, for its details (anyone who can see the event's details).
  route("GET", "calendar/events/:id/extras", async ({ user, params }) => {
    const e = await getDb().query.events.findFirst({ where: eq(schema.events.id, uuid.parse(params.id)) });
    const level = e ? await calendarAccess(user.userId, e.calendarId).then((a) => a.level, () => null) : null;
    if (!e || !level || level === "free_busy") throw notFound("Event");
    return {
      files: (await eventFiles(e)).map((f) => ({ id: f.id, filename: f.filename, contentType: f.contentType, sizeBytes: f.sizeBytes, infected: f.scanStatus === "infected" })),
      bookings: await bookingStates(e.id),
    };
  });
  route("GET", "calendar/attachments/:id", async ({ user, params }) => downloadEventFile(user.userId, uuid.parse(params.id)), { raw: true });
  // Room approvals: what waits for this person, and their decision.
  route("GET", "calendar/approvals", async ({ user }) => listApprovals(user.userId));
  route("POST", "calendar/approvals/:resource/:event", async ({ user, params, body }) => decideBooking(user.userId, uuid.parse(params.resource), uuid.parse(params.event), body));
}
