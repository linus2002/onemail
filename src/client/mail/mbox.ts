/**
 * Splits an mbox file into messages in the browser, streaming, on raw bytes (so 8-bit mail is untouched).
 *
 * A message starts at a "From " separator line at the start of the file or after an empty line
 * (the separator itself is dropped, along with the empty line that ends the previous message).
 * Lines escaped as ">From " (mboxo) or ">>From " (mboxrd) lose one ">". A file without separators
 * (a single .eml) comes out as one message.
 */
const NL = 0x0a, CR = 0x0d, GT = 0x3e;
const FROM_ = [0x46, 0x72, 0x6f, 0x6d, 0x20]; // "From "

function startsWithFrom(line: Uint8Array, at = 0) {
  if (line.length < at + 5) return false;
  for (let i = 0; i < 5; i++) if (line[at + i] !== FROM_[i]) return false;
  return true;
}
const isBlank = (line: Uint8Array) => line.length === 0 || (line.length === 1 && line[0] === NL) || (line.length === 2 && line[0] === CR && line[1] === NL);

export class MboxSplitter {
  private carry: Uint8Array = new Uint8Array(0);
  private current: Uint8Array[] = [];
  private size = 0;
  private prevBlank = true; // the start of the file counts as "after an empty line"
  private started = false;

  /** Feed the next chunk; returns the messages completed by it (each as a list of byte parts). */
  push(chunk: Uint8Array): Uint8Array[][] {
    const data = this.carry.length ? concat([this.carry, chunk]) : chunk;
    const done: Uint8Array[][] = [];
    let start = 0;
    for (let i = 0; i < data.length; i++) {
      if (data[i] !== NL) continue;
      this.line(data.subarray(start, i + 1), done);
      start = i + 1;
    }
    // Keep the unfinished last line for the next chunk (copied: the caller may reuse its buffer).
    this.carry = data.slice(start);
    return done;
  }

  /** Call once at the end of the file. */
  end(): Uint8Array[][] {
    const done: Uint8Array[][] = [];
    if (this.carry.length) { this.line(this.carry, done); this.carry = new Uint8Array(0); }
    this.flush(done);
    return done;
  }

  /** Bytes of the message being built (to keep uploads under a size limit). */
  get pendingBytes() { return this.size; }

  private line(line: Uint8Array, done: Uint8Array[][]) {
    if (this.prevBlank && startsWithFrom(line)) {
      this.flush(done);
      this.started = true;
      this.prevBlank = false;
      return;
    }
    this.started = true;
    // ">From " / ">>From ": drop one ">".
    let i = 0;
    while (i < line.length && line[i] === GT) i++;
    const out = i > 0 && startsWithFrom(line, i) ? line.subarray(1) : line;
    this.current.push(out);
    this.size += out.length;
    this.prevBlank = isBlank(line);
  }

  private flush(done: Uint8Array[][]) {
    if (!this.started) return;
    // The empty line before a separator belongs to the mbox format, not to the message.
    if (this.current.length && isBlank(this.current[this.current.length - 1]!)) this.current.pop();
    if (this.current.some((l) => !isBlank(l))) done.push(this.current);
    this.current = [];
    this.size = 0;
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Whole-string version (tests, small files). */
export function splitMbox(text: string): string[] {
  const s = new MboxSplitter();
  const enc = new TextEncoder(), dec = new TextDecoder();
  return [...s.push(enc.encode(text)), ...s.end()].map((parts) => dec.decode(concat(parts)));
}

/** Streams a File's messages as Blobs, reading CHUNK bytes at a time. */
export async function* mboxMessages(file: Blob, chunkBytes = 4 * 1024 * 1024): AsyncGenerator<{ blob: Blob; offset: number }> {
  const s = new MboxSplitter();
  for (let offset = 0; offset < file.size; offset += chunkBytes) {
    const chunk = new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer());
    for (const parts of s.push(chunk)) yield { blob: new Blob(parts as BlobPart[], { type: "message/rfc822" }), offset: Math.min(file.size, offset + chunkBytes) };
  }
  for (const parts of s.end()) yield { blob: new Blob(parts as BlobPart[], { type: "message/rfc822" }), offset: file.size };
}
