// Spoken forms adapted from the Trelis English normalizer (Apache 2.0, see NOTICE).
const small =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  );
const tens = "  twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const scales = { k: "thousand", m: "million", b: "billion", bn: "billion", t: "trillion" };
const irregular = {
  one: "first",
  two: "second",
  three: "third",
  five: "fifth",
  eight: "eighth",
  nine: "ninth",
  twelve: "twelfth",
};
const units = { $: "dollar", "€": "euro", "£": "pound", USD: "dollar", EUR: "euro", GBP: "pound" };
const digits = (raw) => [...raw.replace(/\D/g, "")].map((d) => small[d]).join(" ");

function cardinal(n) {
  if (n < 20) return small[n];
  if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 ? `-${small[n % 10]}` : "");
  for (const [base, label] of [
    [1e9, "billion"],
    [1e6, "million"],
    [1e3, "thousand"],
    [100, "hundred"],
  ]) {
    if (n >= base)
      return `${cardinal(Math.floor(n / base))} ${label}${n % base ? ` ${cardinal(n % base)}` : ""}`;
  }
}

function ordinal(n) {
  if (!n) return "zero";
  return cardinal(n).replace(
    /[a-z]+$/,
    (word) => irregular[word] ?? (word.endsWith("y") ? `${word.slice(0, -1)}ieth` : `${word}th`),
  );
}

function number(raw) {
  const [whole, fraction] = raw.replaceAll(",", "").split(".");
  if (whole.length > 12) return digits(raw);
  if (fraction) return `${cardinal(+whole)} point ${digits(fraction)}`;
  if (/^0\d/.test(whole) || (!raw.includes(",") && whole.length >= 7)) return digits(whole);
  return cardinal(+whole);
}

function year(n) {
  if (n < 1100 || n > 2099 || (n >= 2000 && n < 2010)) return cardinal(n);
  const end = n % 100;
  return cardinal(Math.floor(n / 100)) + (end ? (end < 10 ? " oh " : " ") + cardinal(end) : " hundred");
}

function money(symbol, raw, fraction = "") {
  const unit = units[symbol];
  const whole = raw.replaceAll(",", "");
  const minor = +fraction.padEnd(2, "0");
  const parts = [];
  if (+whole || !minor)
    parts.push(`${whole.length > 12 ? digits(whole) : cardinal(+whole)} ${unit}${+whole === 1 ? "" : "s"}`);
  if (minor) {
    const names = unit === "pound" ? ["penny", "pence"] : ["cent", "cents"];
    parts.push(`${cardinal(minor)} ${names[minor === 1 ? 0 : 1]}`);
  }
  return parts.join(" and ");
}

const months = "january february march april may june july august september october november december".split(
  " ",
);
const month = `(${[...months, "sept", ...months.map((m) => m.slice(0, 3))].join("|")})\\.?`;
const day = "(\\d{1,2})(?:st|nd|rd|th)?";
const mdy = new RegExp(`\\b${month}\\s+${day}(?:,\\s*([12]\\d{3}))?\\b`, "gi");
const dmy = new RegExp(`\\b${day}\\s+${month}(?:,?\\s+([12]\\d{3}))?\\b`, "gi");

function date(original, name, d, y, dayFirst) {
  if (+d < 1 || +d > 31) return original;
  const full = months.find((m) => m.startsWith(name.toLowerCase()));
  return (dayFirst ? `the ${ordinal(+d)} of ${full}` : `${full} ${ordinal(+d)}`) + (y ? `, ${year(+y)}` : "");
}

export function normalize(text) {
  return text
    .normalize("NFKC")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s*[\u2013\u2014]\s*/g, ", ")
    .replace(
      /(?<![a-z0-9.:-])(\d{1,2}):(\d{2})(?:\s*(a\.m\.|p\.m\.|am\b|pm\b))?(?![a-z0-9:])/gi,
      (all, h, m, period) => {
        if (+h > 23 || +m > 59) return all;
        const hour = cardinal(+h % 12 || 12);
        const suffix = period ? ` ${period.replaceAll(".", "")}` : "";
        return hour + (+m ? (+m < 10 ? " oh " : " ") + cardinal(+m) + suffix : suffix || " o'clock");
      },
    )
    .replace(
      /(?<![a-z])([$€£])\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*(k|m|b|bn|t|thousand|million|billion|trillion)\b/gi,
      (_, symbol, raw, scale) => `${number(raw)} ${scales[scale.toLowerCase()] ?? scale} ${units[symbol]}s`,
    )
    .replace(
      /(?<![a-z])([$€£])\s*(\d+(?:,\d{3})*)(?:\.(\d{1,2}))?(?![a-z0-9]|\.\d)/gi,
      (_, symbol, raw, fraction) => money(symbol, raw, fraction),
    )
    .replace(
      /(?<![A-Za-z0-9.-])(\d+(?:,\d{3})*)(?:\.(\d{1,2}))?\s+(USD|EUR|GBP)\b/g,
      (_, raw, fraction, symbol) => money(symbol, raw, fraction),
    )
    .replace(
      /(?<![a-z0-9.])(-)?(\d+(?:,\d{3})*(?:\.\d+)?)%/gi,
      (_, sign, raw) => `${(sign ? "minus " : "") + number(raw)} percent`,
    )
    .replace(mdy, (all, m, d, y) => date(all, m, d, y, false))
    .replace(dmy, (all, d, m, y) => date(all, m, d, y, true))
    .replace(/(?<![a-z0-9.-])(\d+(?:,\d{3})*)(?:st|nd|rd|th)\b/gi, (_, raw) =>
      raw.replaceAll(",", "").length > 12 ? digits(raw) : ordinal(+raw.replaceAll(",", "")),
    )
    .replace(/(?<![a-z0-9-])\d+(?:-\d+){2,}(?![a-z0-9-])/gi, digits)
    .replace(
      /\b(order|code|pin|id|ext|extension|account|ticket|confirmation|verification|reference|serial)\s+(\d{3,6})\b/gi,
      (_, prefix, raw) => `${prefix} ${digits(raw)}`,
    )
    .replace(
      /\b(in|since|from|until|by|before|after|during|around|circa|year)\s+(1[1-9]\d{2}|20\d{2})\b/gi,
      (_, prefix, raw) => `${prefix} ${year(+raw)}`,
    )
    .replace(
      /(?<![\w.-])(-)?(\d+(?:,\d{3})*(?:\.\d+)?)(?!\w)/g,
      (_, sign, raw) => (sign ? "minus " : "") + number(raw),
    )
    .replace(/\b([ap])\.m\.(?!\w)/gi, "$1m")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\P{ASCII}/gu, "")
    .replace(/[^a-z ,.?!:;'-]/g, " ")
    .trim()
    .replace(/ +/g, " ");
}

const abbreviations = new Set("mr mrs ms dr st vs etc e.g i.e approx".split(" "));

export function take(input, final) {
  const text = input.trim();
  if (!text) return [null, ""];
  let cut = 0;
  for (const match of text.matchAll(/[.?!]+["')\]]*(?=\s|$)/g)) {
    const word = text
      .slice(0, match.index)
      .trimEnd()
      .split(/\s+/)
      .at(-1)
      .toLowerCase()
      .replace(/^[("']+/, "");
    if (match[0][0] === "." && (abbreviations.has(word) || /^\p{L}$/u.test(word))) continue;
    const end = match.index + match[0].length;
    if (cut && end > 240) break;
    cut = end;
    if (cut >= 30) {
      if (final && text.length <= 120 && text.slice(cut).trim().length <= 40) cut = text.length;
      break;
    }
  }
  if (!cut && !final) {
    const clause = /[,;:](?=\s)/g;
    clause.lastIndex = 39;
    for (let match = clause.exec(text); match && clause.lastIndex <= 120; match = clause.exec(text)) {
      // Splitting a list here can leave a short, loop-prone last item.
      if (
        match[0] === "," &&
        text.slice(0, match.index).includes(",") &&
        /^\s+(?:and|or)\b/i.test(text.slice(clause.lastIndex))
      )
        continue;
      cut = clause.lastIndex;
      break;
    }
    if (!cut && text.length > 120) cut = text.lastIndexOf(" ", 119);
    if (cut <= 0) return [null, text];
  }
  if (!cut) cut = text.length;
  if (cut > 240) {
    const head = text.slice(0, 240);
    const clause = Math.max(...[", ", "; ", ": "].map((s) => head.lastIndexOf(s))) + 1;
    cut = clause > 40 ? clause : head.lastIndexOf(" ") > 0 ? head.lastIndexOf(" ") : 240;
  }
  return [text.slice(0, cut).trim(), text.slice(cut).trim()];
}

// The pinned BPE splits normalized ASCII into isolated words, spaces and
// punctuation. Merge the leftmost lowest-rank pair within each isolated span.
export function tokenizer({ model: { vocab, merges } }) {
  const ranks = new Map(merges.map(([a, b], rank) => [`${a}\0${b}`, rank]));
  const stop = vocab["[STOP]"];
  function encode(text) {
    const ids = [stop, vocab["[TEXT]"]];
    for (const span of text.match(/\s+|\w+|[^\w\s]+/g) ?? []) {
      const symbols = [...span];
      while (symbols.length > 1) {
        let best = Infinity;
        let index;
        for (let i = 1; i < symbols.length; i++) {
          const rank = ranks.get(`${symbols[i - 1]}\0${symbols[i]}`);
          if (rank < best) {
            best = rank;
            index = i;
          }
        }
        if (best === Infinity) break;
        symbols.splice(index - 1, 2, symbols[index - 1] + symbols[index]);
      }
      for (const symbol of symbols) ids.push(vocab[symbol] ?? vocab["[UNK]"]);
    }
    return [...ids, vocab["[START]"]];
  }
  return { stop, encode };
}
