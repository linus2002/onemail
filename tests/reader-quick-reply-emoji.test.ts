import { describe, expect, it } from "vitest";
import { EMOJI, EMOJI_CATEGORIES, moveInGrid, parseRecent, pushRecent, RECENT_MAX, searchEmoji } from "@/client/ui/emoji-data";
import { popoverPosition } from "@/client/ui/EmojiPicker";
import { firstName, getQuickDraft, hasQuickDrafts, initials, quickReplyHtml, quickReplyPlain, setQuickDraft, textToHtml } from "@/client/ui/quick-reply";
import { fromQuery } from "@/client/ui/ContactCard";

describe("emoji list", () => {
  it("has a few hundred emoji, every one named and in a known category, none twice", () => {
    expect(EMOJI.length).toBeGreaterThan(300);
    for (const e of EMOJI) {
      expect(e.char.length).toBeGreaterThan(0);
      expect(e.name).toMatch(/^[a-z0-9][a-z0-9 -]*$/);
      expect(EMOJI_CATEGORIES).toContain(e.cat);
    }
    expect(new Set(EMOJI.map((e) => e.char)).size).toBe(EMOJI.length);
  });

  it("searches by English name, word starts first, every word must match", () => {
    expect(searchEmoji("")).toEqual([]);
    expect(searchEmoji("thumbs up").map((e) => e.char)).toContain("👍");
    expect(searchEmoji("heart")[0]!.name.startsWith("heart")).toBe(true);
    expect(searchEmoji("pizza").map((e) => e.char)).toEqual(["🍕"]);
    expect(searchEmoji("zzzznothing")).toEqual([]);
    expect(searchEmoji("👍")[0]!.char).toBe("👍");
  });

  it("keeps recently used emoji first, without repeats, capped", () => {
    expect(pushRecent(["😀", "👍"], "👍")).toEqual(["👍", "😀"]);
    const many = Array.from({ length: 40 }, (_, i) => String(i));
    expect(pushRecent(many, "x")).toHaveLength(RECENT_MAX);
    expect(parseRecent(null)).toEqual([]);
    expect(parseRecent("not json")).toEqual([]);
    expect(parseRecent(JSON.stringify(["😀", 3, "", "👍"]))).toEqual(["😀", "👍"]);
  });

  it("moves through the grid with the arrow keys, staying inside it", () => {
    expect(moveInGrid(0, "ArrowRight", 9, 20)).toBe(1);
    expect(moveInGrid(0, "ArrowLeft", 9, 20)).toBe(0);
    expect(moveInGrid(3, "ArrowDown", 9, 20)).toBe(12);
    expect(moveInGrid(15, "ArrowDown", 9, 20)).toBe(15);
    expect(moveInGrid(12, "ArrowUp", 9, 20)).toBe(3);
    expect(moveInGrid(5, "End", 9, 20)).toBe(19);
    expect(moveInGrid(0, "ArrowRight", 9, 0)).toBe(-1);
  });

  it("places a popover below its anchor, above when there's no room, always on screen", () => {
    const rect = (left: number, top: number) => ({ left, top, bottom: top + 20, right: left + 30, width: 30, height: 20, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
    expect(popoverPosition(rect(100, 100), 300, 200, 1200, 800)).toEqual({ left: 100, top: 126 });
    expect(popoverPosition(rect(100, 700), 300, 200, 1200, 800)).toEqual({ left: 100, top: 494 });
    expect(popoverPosition(rect(1100, 100), 300, 200, 1200, 800).left).toBe(892);
    expect(popoverPosition(null, 300, 200, 1200, 800)).toEqual({ left: 450, top: 300 });
  });
});

describe("quick reply", () => {
  it("writes typed text as the editor does, escaped", () => {
    expect(textToHtml("Hi <b>\n\nThanks & bye")).toBe("<div>Hi &lt;b&gt;</div><div><br></div><div>Thanks &amp; bye</div>");
  });

  it("puts the signature above the quoted message, or below it", () => {
    const quote = "<div>On Monday, Ana wrote:</div><blockquote>Hello</blockquote>";
    expect(quickReplyHtml({ text: "Thanks\n", quote, signature: "Rui" })).toBe(`<div>Thanks</div><div data-signature="1"><br>-- <br>Rui</div><br>${quote}`);
    expect(quickReplyHtml({ text: "Thanks", quote, signature: "Rui", signatureBelowQuote: true })).toBe(`<div>Thanks</div><br>${quote}<div data-signature="1"><br>-- <br>Rui</div>`);
    expect(quickReplyHtml({ text: "Thanks", quote })).toBe(`<div>Thanks</div><br>${quote}`);
  });

  it("in plain text puts the signature above the quote", () => {
    const body = quickReplyPlain({ text: "Thanks", quote: "\nOn Monday, Ana wrote:\n> Hello", signature: "Rui" });
    expect(body.indexOf("-- \nRui")).toBeGreaterThan(body.indexOf("Thanks"));
    expect(body.indexOf("-- \nRui")).toBeLessThan(body.indexOf("On Monday"));
    expect(body).toContain("> Hello");
  });

  it("keeps unsent text per message, and forgets empty text", () => {
    setQuickDraft("mb", "m1", { text: "draft", all: true });
    expect(getQuickDraft("mb", "m1")).toEqual({ text: "draft", all: true });
    expect(getQuickDraft("mb", "m2")).toBeUndefined();
    expect(hasQuickDrafts()).toBe(true);
    setQuickDraft("mb", "m1", { text: "   ", all: false });
    expect(getQuickDraft("mb", "m1")).toBeUndefined();
    expect(hasQuickDrafts()).toBe(false);
  });

  it("names people briefly", () => {
    expect(firstName("Ana Lima", "ana@x.com")).toBe("Ana");
    expect(firstName(null, "ana.lima@x.com")).toBe("ana.lima");
    expect(firstName("ana@x.com", "ana@x.com")).toBe("ana");
    expect(initials("Ana Maria Lima", "a@x.com")).toBe("AL");
    expect(initials("Ana", "a@x.com")).toBe("A");
    expect(initials(null, "zed@x.com")).toBe("Z");
  });

  it("searches a person's mail with the search box's from: syntax", () => {
    expect(fromQuery("ana@x.com")).toBe("from:ana@x.com");
  });
});
