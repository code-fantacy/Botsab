import type { ReactNode } from "react";

// WhatsApp text formatting: *bold*, _italic_, ~strikethrough~ and ```monospace```.
// Like WhatsApp, a marker only counts at the edge of a word (so 5*3*2 stays as it is).

type Rule = { re: RegExp; kind: "b" | "i" | "s" | "m" };
const RULES: Rule[] = [
  { re: /```([\s\S]+?)```/, kind: "m" },
  { re: /(?<![\p{L}\p{N}*])\*(?=\S)([^*\n]*?\S)\*(?![\p{L}\p{N}*])/u, kind: "b" },
  { re: /(?<![\p{L}\p{N}_])_(?=\S)([^_\n]*?\S)_(?![\p{L}\p{N}_])/u, kind: "i" },
  { re: /(?<![\p{L}\p{N}~])~(?=\S)([^~\n]*?\S)~(?![\p{L}\p{N}~])/u, kind: "s" },
];

export type Segment = { text: string; kind: Rule["kind"] | null };

/** Splits text into plain and formatted parts. Formatting inside formatting is kept for bold/italic/strike. */
export function parseWaFormat(text: string): Segment[] {
  const out: Segment[] = [];
  let rest = text;
  while (rest) {
    let best: { m: RegExpExecArray; kind: Rule["kind"] } | null = null;
    for (const r of RULES) {
      const m = r.re.exec(rest);
      if (m && (!best || m.index < best.m.index)) best = { m, kind: r.kind };
    }
    if (!best) {
      out.push({ text: rest, kind: null });
      break;
    }
    if (best.m.index > 0) out.push({ text: rest.slice(0, best.m.index), kind: null });
    out.push({ text: best.m[1], kind: best.kind });
    rest = rest.slice(best.m.index + best.m[0].length);
  }
  return out;
}

function render(text: string, depth: number): ReactNode[] {
  return parseWaFormat(text).map((s, i) => {
    if (!s.kind) return s.text;
    if (s.kind === "m") return <code key={i} className="rounded bg-slate-900/5 px-1 font-mono text-[13px]">{s.text}</code>;
    const inner = depth < 3 ? render(s.text, depth + 1) : s.text;
    if (s.kind === "b") return <strong key={i} className="font-bold">{inner}</strong>;
    if (s.kind === "i") return <em key={i}>{inner}</em>;
    return <s key={i}>{inner}</s>;
  });
}

/** WhatsApp-formatted text as React nodes. */
export function WaText({ text }: { text: string }) {
  return <>{render(text, 0)}</>;
}
