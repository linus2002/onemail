import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { getDb, schema } from "@/server/db";
import { createGroup, createPost, feed } from "@/server/apps/streams";
import * as polls from "@/server/apps/stream-polls";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let ann: string, ben: string, cat: string, dan: string, zed: string, groupId: string;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Polls", domain: "polls.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  ann = r.user.id;
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const invite = async (local: string, name: string) => {
    const inv = await createInvitation(ctx, { displayName: name, localPart: local, domainId, role: "user" });
    return (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  };
  ben = await invite("ben", "Ben Ito");
  cat = await invite("cat", "Cat Roy");
  dan = await invite("dan", "Dan Moe"); // in the organization, not in the group
  zed = (await register({ orgName: "Other", domain: "polls-other.test", localPart: "zed", displayName: "Zed Ward", password: PW }, client)).user.id;
  groupId = (await createGroup(ann, { name: "Team", description: "", memberEmails: ["ben@polls.test", "cat@polls.test"] })).group.id;
});

const err = async (p: Promise<unknown>) => p.then(() => null, (e: { code?: string }) => e.code ?? "error");
const post = (by: string, text = "Poll") => createPost(by, { groupId, text, mentions: [] });
const future = () => new Date(Date.now() + 3_600_000).toISOString();

describe("Streams polls", () => {
  it("adds a poll to a post: its author or a moderator, 2 to 10 different options, one per post", async () => {
    const p = await post(ben, "Lunch?");
    expect(await err(polls.createPoll(cat, p.id, { question: "Where?", options: ["A", "B"] }))).toBe("forbidden");
    expect(await err(polls.createPoll(dan, p.id, { question: "Where?", options: ["A", "B"] }))).toBe("not_found");
    expect(await err(polls.createPoll(zed, p.id, { question: "Where?", options: ["A", "B"] }))).toBe("not_found");
    expect(await err(polls.createPoll(ben, p.id, { question: "Where?", options: ["A"] }))).toBe("invalid_input");
    expect(await err(polls.createPoll(ben, p.id, { question: "Where?", options: ["A", "a"] }))).toBe("invalid_input");
    expect(await err(polls.createPoll(ben, p.id, { question: "Where?", options: Array.from({ length: 11 }, (_, i) => `o${i}`) }))).toBe("invalid_input");
    expect(await err(polls.createPoll(ben, p.id, { question: "", options: ["A", "B"] }))).toBe("invalid_input");
    expect(await err(polls.createPoll(ben, p.id, { question: "Where?", options: ["A", "B"], closesAt: new Date(Date.now() - 1000).toISOString() }))).toBe("invalid_input");
    const made = await polls.createPoll(ben, p.id, { question: "Where?", options: ["Pizza", " Sushi ", ""] });
    expect(made).toMatchObject({ question: "Where?", multiple: false, closed: false, voters: 0 });
    expect((made as polls.PollView).options.map((o) => o.label)).toEqual(["Pizza", "Sushi"]);
    expect(await err(polls.createPoll(ben, p.id, { question: "Again", options: ["A", "B"] }))).toBe("conflict");
    // A moderator may add one to someone else's post.
    const q = await post(cat, "Next sprint");
    await polls.createPoll(ann, q.id, { question: "Length?", options: ["1 week", "2 weeks"] });
  });

  it("counts single-choice votes, shows who voted, and lets people change their vote", async () => {
    const p = await post(ann);
    const poll = await polls.createPoll(ann, p.id, { question: "Release day?", options: ["Mon", "Tue", "Wed"] }) as polls.PollView;
    const [mon, tue] = poll.options;
    expect(await err(polls.vote(ben, poll.id, [mon!.id, tue!.id]))).toBe("invalid_input");
    await polls.vote(ben, poll.id, [mon!.id]);
    await polls.vote(cat, poll.id, [mon!.id]);
    let v = await polls.vote(ben, poll.id, [tue!.id]); // changed mind
    expect(v.voters).toBe(2);
    expect(v.options.map((o) => [o.label, o.votes, o.mine, o.names])).toEqual([["Mon", 1, false, ["Cat Roy"]], ["Tue", 1, true, ["Ben Ito"]], ["Wed", 0, false, []]]);
    // Taking the vote back.
    v = await polls.vote(cat, poll.id, []);
    expect(v.voters).toBe(1);
    // An option of another poll doesn't count.
    const other = await polls.createPoll(ann, (await post(ann)).id, { question: "Other", options: ["X", "Y"] }) as polls.PollView;
    expect(await err(polls.vote(ben, poll.id, [other.options[0]!.id]))).toBe("invalid_input");
    // In the feed, for members.
    const f = await feed(cat, { groupId });
    const shown = f.posts.find((x) => x.id === p.id)!.poll!;
    expect(shown.options.find((o) => o.label === "Tue")!.names).toEqual(["Ben Ito"]);
  });

  it("allows several choices on a multiple-choice poll, within its own options", async () => {
    const p = await post(ben);
    const poll = await polls.createPoll(ben, p.id, { question: "Which days?", options: ["Mon", "Tue", "Wed"], multiple: true, closesAt: future() }) as polls.PollView;
    const ids = poll.options.map((o) => o.id);
    const v = await polls.vote(cat, poll.id, [ids[0]!, ids[2]!, ids[0]!]);
    expect(v.options.map((o) => o.votes)).toEqual([1, 0, 1]);
    expect(v.voters).toBe(1);
    expect(await err(polls.vote(cat, poll.id, [...ids, ids[0]!.replace(/^.{8}/, "00000000")]))).toBe("invalid_input");
  });

  it("refuses votes once closed, early or by its closing time; only its author or a moderator closes it", async () => {
    const p = await post(ben);
    const poll = await polls.createPoll(ben, p.id, { question: "Done?", options: ["Yes", "No"] }) as polls.PollView;
    expect(await err(polls.closePoll(cat, poll.id))).toBe("forbidden");
    expect(await err(polls.closePoll(dan, poll.id))).toBe("not_found");
    const closed = await polls.closePoll(ben, poll.id);
    expect(closed.closed).toBe(true);
    expect(await err(polls.vote(cat, poll.id, [poll.options[0]!.id]))).toBe("invalid_input");
    // A moderator can close someone else's.
    const q = await post(cat);
    const other = await polls.createPoll(cat, q.id, { question: "Ok?", options: ["Yes", "No"], closesAt: future() }) as polls.PollView;
    expect((await polls.closePoll(ann, other.id)).closed).toBe(true);
    // Past its closing time.
    const r = await post(cat);
    const timed = await polls.createPoll(cat, r.id, { question: "Soon?", options: ["Yes", "No"], closesAt: future() }) as polls.PollView;
    await getDb().update(schema.streamPolls).set({ closesAt: new Date(Date.now() - 1000) }).where(eq(schema.streamPolls.id, timed.id));
    expect(await err(polls.vote(ben, timed.id, [timed.options[0]!.id]))).toBe("invalid_input");
  });

  it("keeps people outside the group out", async () => {
    const p = await post(ann);
    const poll = await polls.createPoll(ann, p.id, { question: "Who?", options: ["Me", "You"] }) as polls.PollView;
    expect(await err(polls.vote(dan, poll.id, [poll.options[0]!.id]))).toBe("not_found");
    expect(await err(polls.vote(zed, poll.id, [poll.options[0]!.id]))).toBe("not_found");
    expect(await err(polls.deletePoll(ben, poll.id))).toBe("forbidden");
    await polls.deletePoll(ann, poll.id);
    expect(await err(polls.vote(ben, poll.id, [poll.options[0]!.id]))).toBe("not_found");
  });

  it("takes concurrent votes on a single-choice poll one at a time: one vote stays", async () => {
    const p = await post(ann);
    const poll = await polls.createPoll(ann, p.id, { question: "Race?", options: ["A", "B", "C"] }) as polls.PollView;
    const ids = poll.options.map((o) => o.id);
    await Promise.all([0, 1, 2, 0, 1, 2].map((i) => polls.vote(ben, poll.id, [ids[i]!]).catch(() => null)));
    const rows = await getDb().select().from(schema.streamPollVotes).where(eq(schema.streamPollVotes.pollId, poll.id));
    expect(rows.filter((r) => r.userId === ben)).toHaveLength(1);
  });

  it("creates a post with its poll in one request, and refuses an empty post or a bad poll without leaving a post", async () => {
    const before = (await feed(ann, { groupId })).posts.length;
    const made = await createPost(ann, { groupId, text: "", mentions: [], poll: { question: "Only a poll?", options: ["Yes", "No"] } });
    const shown = (await feed(ann, { groupId })).posts.find((x) => x.id === made.id)!;
    expect(shown.poll!.question).toBe("Only a poll?");
    expect(await err(createPost(ann, { groupId, text: "", mentions: [], withPoll: true } as never))).toBe("invalid_input");
    expect(await err(createPost(ann, { groupId, text: "", mentions: [], poll: { question: "Bad", options: ["Same", "same"] } }))).toBe("invalid_input");
    expect((await feed(ann, { groupId })).posts.length).toBe(before + 1);
  });

  it("still takes an older client's empty post with withPoll, then its poll (audit round 8)", async () => {
    const { NextRequest } = await import("next/server");
    const { dispatch } = await import("@/server/api/router");
    const { createSession } = await import("@/server/auth/service");
    const token = (await createSession(ann, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
    const call = async (url: string, body: unknown) => {
      const req = new NextRequest(`http://localhost:3000/api/${url}`, { method: "POST", headers: { cookie: `rm_session=${token}`, origin: "http://localhost:3000", "content-type": "application/json" }, body: JSON.stringify(body) });
      const res = await dispatch(req, url.split("/"));
      return { status: res.status, json: await res.json().catch(() => null) as { id?: string } | null };
    };
    const made = await call("streams/posts", { groupId, text: "", mentions: [], withPoll: true });
    expect(made.status).toBe(200);
    expect((await call(`streams/posts/${made.json!.id}/poll`, { question: "Legacy?", options: ["A", "B"] })).status).toBe(200);
    expect((await feed(ann, { groupId })).posts.find((x) => x.id === made.json!.id)!.poll!.question).toBe("Legacy?");
    // Without anything to post it's still refused.
    expect((await call("streams/posts", { groupId, text: "", mentions: [] })).status).toBe(400);
  });
});
