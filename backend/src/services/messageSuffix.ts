// Anti-ban suffixes appended to campaign messages so each send differs.

export const INVISIBLE_CHARS = ["​", "‌", "‍", "‎", "‏", "﻿"];

// WhatsApp formats *bold*, _italic_, ~strike~ and ```mono``` only when the
// closing marker is followed by whitespace, punctuation or the end of the text.
// Some zero-width characters (e.g. U+200C) count as letters, so a message that
// ends in a formatted word would show its raw markers. Three plain spaces before
// the hidden characters keep the formatting intact.
export const INVISIBLE_SEPARATOR = "   ";

export function invisibleSuffix(length: number, rand: () => number = Math.random): string {
  const chars = Array.from({ length }, () => INVISIBLE_CHARS[Math.floor(rand() * INVISIBLE_CHARS.length)]);
  return INVISIBLE_SEPARATOR + chars.join("");
}

export function hexSuffix(length: number, rand: () => number = Math.random): string {
  const hex = "0123456789abcdef";
  return " [" + Array.from({ length }, () => hex[Math.floor(rand() * 16)]).join("") + "]";
}

export function applySuffix(
  text: string,
  opts: { appendSuffix: boolean; suffixType: "invisible" | "hex"; suffixLength: number },
  rand: () => number = Math.random,
): string {
  if (!opts.appendSuffix) return text;
  return opts.suffixType === "hex" ? text + hexSuffix(opts.suffixLength, rand) : text + invisibleSuffix(opts.suffixLength, rand);
}
