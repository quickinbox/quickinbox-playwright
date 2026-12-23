/**
 * Reading emails and text messages: HTML to text, links, and one-time codes.
 *
 * Everything here runs in linear time: no regular expression can backtrack over
 * the whole input, and each number or link is judged from a window of bounded
 * size around it. Inputs are capped too (the first 1,000,000 characters of HTML, 200,000 of
 * text and of the words in the HTML, and 500 links are read), so a huge or hostile email can't
 * hang a test run.
 */
import { LEGACY_REFERENCE_NAMES, NAMED_REFERENCES } from './entities.js';
import { QuickInboxError } from './errors.js';
import { checkFlag, checkMatcher, describeKind, matchesText, optionsOf, type TextMatcher } from './util.js';

/** The most characters read from one source when looking for codes and for links in text. */
const MAX_SCAN_CHARS = 200_000;
/** The most characters of HTML that htmlToText() and extractLinks() read. */
const MAX_HTML_CHARS = 1_000_000;
/** The most links collected from one email. @internal */
export const MAX_LINKS = 500;
/** The most characters of a link's HTML read for its text. */
const LINK_HTML_CHARS = 4000;

// ---------------------------------------------------------------------------
// HTML to text
// ---------------------------------------------------------------------------

/**
 * What browsers show for &#128; to &#159;: the Windows-1252 characters (&#150; is an
 * en dash, &#146; a curly apostrophe), not invisible C1 control characters.
 */
const WINDOWS_1252 =
  '\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f' +
  '\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178';

function decodeEntity(body: string, whole: string): string {
  if (body[0] === '#') {
    const value = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    if (!Number.isFinite(value) || value <= 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return '\ufffd';
    if (value >= 0x80 && value <= 0x9f) return WINDOWS_1252[value - 0x80] as string;
    return String.fromCodePoint(value);
  }
  // Names are read in their exact letter case, as browsers do: "&rArr;" is ⇒ and "&rarr;" →.
  return NAMED_REFERENCES.get(body) ?? whole;
}

/**
 * A reference in a page's text as a browser shows it: "&name;", or one of the legacy names
 * without its ";" ("&nbsp482910" is a space and 482910), also at the start of a longer name
 * that is no reference ("&notit;" is "¬it;", while "&notin;" is a reference of its own, "∉").
 */
function decodeTextEntity(token: string, body: string | undefined, legacy: string | undefined): string {
  if (legacy !== undefined) return NAMED_REFERENCES.get(legacy) ?? token;
  const decoded = decodeEntity(body as string, token);
  if (decoded !== token || body![0] === '#') return decoded;
  const prefix = LEGACY_REFERENCE_NAMES.find((name) => body!.startsWith(name));
  return prefix === undefined ? token : `${NAMED_REFERENCES.get(prefix) as string}${token.slice(prefix.length + 1)}`;
}

/**
 * A character reference in an attribute's value, as browsers read it: "&name;"; a number
 * ("&#233;", "&#xE9;"), also without its ";" ("&#39" is an apostrophe), with all its digits;
 * or a legacy name without ";" ("&amp"), but not before "=", a letter or a digit ("?a=1&copy=2"
 * keeps "&copy").
 */
const ENTITY = new RegExp(
  `&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]{1,31}(?=;));?|&(${LEGACY_REFERENCE_NAMES.join('|')})(?![=a-zA-Z0-9])`,
  'g',
);

/** Decodes the HTML character references in an attribute's value: &amp; &eacute; &#233; &#xE9; */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(ENTITY, (whole, body: string | undefined, legacy: string | undefined) =>
    legacy !== undefined ? (NAMED_REFERENCES.get(legacy) ?? whole) : decodeEntity(body as string, whole),
  );
}

// Not noscript: mail apps run no scripts, so they show what is in it, as a browser with scripts off does.
// Not head: browsers keep only what is never shown in it (title, style, meta...), and show what
// else is there (text, links) in the body. A tag's name ends at a space, "/" or ">", as browsers
// read it: <style.x> is no style element.
const INVISIBLE_OPENER = /<!--|<(style|script|title|template|iframe|noembed|noframes)(?=[ \t\n\r\f/>])[^<>]*>/gi;
const TEMPLATE_TAG = /<(\/?)template(?=[ \t\n\r\f/>])/gi;
const CLOSING_TAGS = new Map<string, RegExp>();

/** Finds `</name` in any letter case (with its name ended as browsers end one), from `from` on; -1 when there is none. */
function findClosingTag(html: string, name: string, from: number): number {
  let pattern = CLOSING_TAGS.get(name);
  if (!pattern) {
    pattern = new RegExp(`</${name}(?=[ \\t\\n\\r\\f/>])`, 'gi');
    CLOSING_TAGS.set(name, pattern);
  }
  pattern.lastIndex = from;
  return pattern.exec(html)?.index ?? -1;
}

const COMMENT_CLOSE = /--!?>/g;

/**
 * Where the comment whose "<!--" is at `lt` ends (the index just after it), or -1 when nothing
 * ends it. As browsers read comments: "<!-->" and "<!--->" are whole (empty) ones, and "--!>"
 * ends one as "-->" does.
 */
function commentEnd(html: string, lt: number): number {
  const at = lt + 4;
  if (html.startsWith('>', at)) return at + 1;
  if (html.startsWith('->', at)) return at + 2;
  COMMENT_CLOSE.lastIndex = at;
  const close = COMMENT_CLOSE.exec(html);
  return close === null ? -1 : close.index + close[0].length;
}

/**
 * Where the template element whose content starts at `from` ends: the index of the
 * "</template" that matches it (templates can hold templates), or -1 when none does.
 */
function templateEnd(html: string, from: number): number {
  let depth = 1;
  TEMPLATE_TAG.lastIndex = from;
  for (let m = TEMPLATE_TAG.exec(html); m !== null; m = TEMPLATE_TAG.exec(html)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return m.index;
  }
  return -1;
}

/**
 * Removes HTML comments and the content of style, script, title, template, iframe, noembed and
 * noframes elements, in one pass that never reads the same text twice. It reads HTML that
 * normalizeTags() has made plain (no "<" or ">" inside a tag, a comment or a script).
 * Positions are always found in the HTML itself, never in a lowercased copy
 * (whose length can differ: "İ" becomes two characters).
 */
function stripInvisible(html: string): string {
  if (!html.includes('<')) return html;
  const opener = INVISIBLE_OPENER;
  opener.lastIndex = 0;
  const nextClose = new Map<string, number>();
  // Once a template has no end that matches it, templates end at their first "</template".
  let plainTemplates = false;
  let out = '';
  let pos = 0;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(html)) !== null) {
    out += html.slice(pos, match.index);
    if (match[0] === '<!--') {
      const end = commentEnd(html, match.index);
      pos = end === -1 ? html.length : end;
    } else {
      out += ' ';
      const name = (match[1] as string).toLowerCase();
      let close = nextClose.get(name);
      if (close === undefined || (close !== -1 && close < opener.lastIndex)) {
        close = findClosingTag(html, name, opener.lastIndex);
        nextClose.set(name, close);
      }
      if (name === 'template' && close !== -1 && !plainTemplates) {
        const end = templateEnd(html, opener.lastIndex);
        if (end === -1) plainTemplates = true;
        else close = end;
      }
      if (close === -1) {
        // No closing tag: only the opening tag goes.
        pos = opener.lastIndex;
      } else {
        const end = html.indexOf('>', close);
        pos = end === -1 ? html.length : end + 1;
      }
    }
    opener.lastIndex = pos;
  }
  return out + html.slice(pos);
}

/**
 * Stand-ins that normalizeTags() puts inside tags: noncharacters, which real text never holds.
 * TAG_LT and TAG_GT stand for a "<" and a ">" there (attributeValue() gives them back), and
 * TAG_MARK for a quote or "=" in a tag with an odd name (<a.b="c>): the patterns below would
 * read a value there that browsers don't.
 */
const TAG_LT = '\ufdd0';
const TAG_GT = '\ufdd1';
const TAG_MARK = '\ufdd2';
const STAND_INS: Readonly<Record<string, string>> = { '<': TAG_LT, '>': TAG_GT, '"': TAG_MARK, "'": TAG_MARK, '=': TAG_MARK };
const AS_TEXT: Readonly<Record<string, string>> = { '<': '&lt;', '&': '&amp;' };
const STOOD_IN = /[\ufdd0\ufdd1]/g;
const LT = /</g;
const LT_OR_AMP = /[<&]/g;
const IN_TAG = /[<>]/g;
const IN_ODD_TAG = /[<>"'=]/g;
/** A tag name the patterns below read whole. */
const PLAIN_NAME = /^[a-zA-Z][a-zA-Z0-9:-]*$/;

/**
 * Elements whose content is text up to their end tag, never markup, as browsers read them.
 * `hidden` ones are never shown (stripInvisible drops them); a textarea shows its text, with
 * character references read, and xmp shows its text as it is.
 */
const RAW_TEXT = new Map<string, 'hidden' | 'text' | 'source'>([
  ['script', 'hidden'],
  ['style', 'hidden'],
  ['title', 'hidden'],
  ['iframe', 'hidden'],
  ['noembed', 'hidden'],
  ['noframes', 'hidden'],
  ['textarea', 'text'],
  ['xmp', 'source'],
]);

function isAsciiLetter(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'));
}

function isHtmlSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

/**
 * Where a tag ends whose attributes start at `from` (just after its name): the index of its
 * ">", or -1 when it has none. It reads them as browsers do, and as TAG_ATTRIBUTE does: a name
 * (whose first character may be "=" or a quote), then perhaps "=" and a value. A quote right
 * after the "=" opens a value only when one closes it (`lastQuote` holds where the last " and '
 * are); else it starts the next name, so the tag ends at the next ">", where browsers would read
 * on to the end of the email.
 */
function tagEnd(html: string, from: number, lastQuote: { '"': number; "'": number }): number {
  const n = html.length;
  let k = from;
  while (k < n) {
    const c = html[k];
    if (c === '>') return k;
    if (isHtmlSpace(c) || c === '/') {
      k++;
      continue;
    }
    k++;
    while (k < n && !isHtmlSpace(html[k]) && html[k] !== '/' && html[k] !== '>' && html[k] !== '=') k++;
    let j = k;
    while (isHtmlSpace(html[j])) j++;
    if (html[j] !== '=') continue;
    j++;
    while (isHtmlSpace(html[j])) j++;
    k = j;
    const q = html[k];
    if (q === '"' || q === "'") {
      if (lastQuote[q] > k) k = html.indexOf(q, k + 1) + 1;
    } else {
      while (k < n && !isHtmlSpace(html[k]) && html[k] !== '>') k++;
    }
  }
  return -1;
}

/** Whether `name` (in lower case) is at `at`, in any letter case, ended as browsers end a tag's name. */
function namedAt(html: string, at: number, name: string): boolean {
  const after = html[at + name.length];
  return (isHtmlSpace(after) || after === '/' || after === '>') && html.slice(at, at + name.length).toLowerCase() === name;
}

/**
 * Where the content of a script element ends, given where its first "</script" (`close`) and
 * the first "<!--" from its start on (`escape`) are: at that "</script", unless the "<!--" comes
 * first. Then browsers read on: after a "<!--", a "<script" makes the next "</script" part of
 * the content, until a "-->". -1 when nothing ends it.
 */
function scriptEnd(html: string, close: number, escape: number): number {
  if (close === -1 || escape === -1 || escape > close) return close;
  let state: 'data' | 'escaped' | 'double' = 'escaped';
  // The dashes of "<!--" count for a "-->": "<!-->" ends at once.
  let dashes = 2;
  for (let k = escape + 4; k < html.length; k++) {
    const ch = html[k];
    if (ch === '-') {
      dashes++;
      continue;
    }
    const afterDashes = dashes >= 2;
    dashes = 0;
    if (ch === '>') {
      if (afterDashes) state = 'data';
    } else if (ch !== '<') {
      continue;
    } else if (html[k + 1] === '/') {
      if (!namedAt(html, k + 2, 'script')) continue;
      if (state !== 'double') return k;
      state = 'escaped';
      k += 8;
    } else if (state === 'data') {
      if (html.startsWith('<!--', k)) {
        state = 'escaped';
        dashes = 2;
        k += 3;
      }
    } else if (state === 'escaped' && namedAt(html, k + 1, 'script')) {
      state = 'double';
      k += 7;
    }
  }
  return -1;
}

/**
 * Browsers read a "<" inside a tag as part of it: '<a href="x"<span>' is one tag, with an
 * attribute named "<span", and in <a href=a<b> the value is "a<b". The patterns below end a tag
 * at any "<", which keeps them fast on broken HTML, so this finds, in one pass, where each tag
 * ends as browsers read it, and puts stand-ins in place of each "<" and ">" inside it (and of
 * the quotes and "=" in a tag with an odd name): the patterns then read each tag whole. It makes
 * plain text of comments and of the content of elements that hold text, not markup (script,
 * style, title, textarea...). After a tag or comment that never ends, the rest is left as it is,
 * so it is read as before.
 */
function normalizeTags(html: string): string {
  if (!html.includes('<')) return html;
  const n = html.length;
  const lastQuote = { '"': html.lastIndexOf('"'), "'": html.lastIndexOf("'") };
  const nextClose = new Map<string, number>();
  let nextEscape = -2;
  // Once a script has no end as browsers read it, scripts end at their first "</script".
  let plainScripts = false;
  const pieces: string[] = [];
  let copied = 0;
  // Puts in place of each character that `pattern` finds from `from` to `to` what `map` has for it.
  const swap = (from: number, to: number, pattern: RegExp, map: Readonly<Record<string, string>>): void => {
    const part = html.slice(from, to);
    pattern.lastIndex = 0;
    if (!pattern.test(part)) return;
    pieces.push(html.slice(copied, from), part.replace(pattern, (ch) => map[ch] as string));
    copied = to;
  };
  const closing = (name: string, from: number): number => {
    let close = nextClose.get(name);
    if (close === undefined || (close !== -1 && close < from)) {
      close = findClosingTag(html, name, from);
      nextClose.set(name, close);
    }
    return close;
  };
  let i = 0;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    const next = html[lt + 1];
    if (html.startsWith('<!--', lt)) {
      // What is in a comment is no markup: stripInvisible looks for no tag there.
      const end = commentEnd(html, lt);
      if (end === -1) break;
      swap(lt + 4, end, LT, STAND_INS);
      i = end;
      continue;
    }
    if (next === '!' || next === '?' || (next === '/' && !isAsciiLetter(html[lt + 2]))) {
      // "<!doctype html>", "<?xml ...?>", "</ x>": up to the next ">", as browsers read them.
      const end = html.indexOf('>', lt + 1);
      if (end === -1) break;
      swap(lt + 1, end, LT, STAND_INS);
      i = end + 1;
      continue;
    }
    const nameStart = next === '/' ? lt + 2 : lt + 1;
    if (!isAsciiLetter(html[nameStart])) {
      // "< 3", "<482910>": text.
      i = lt + 1;
      continue;
    }
    // A tag's name runs to a space, "/" or ">", whatever is in it.
    let nameEnd = nameStart + 1;
    while (nameEnd < n && !isHtmlSpace(html[nameEnd]) && html[nameEnd] !== '/' && html[nameEnd] !== '>') nameEnd++;
    const end = tagEnd(html, nameEnd, lastQuote);
    if (end === -1) break;
    const name = html.slice(nameStart, nameEnd);
    swap(lt + 1, end, PLAIN_NAME.test(name) ? IN_TAG : IN_ODD_TAG, STAND_INS);
    i = end + 1;
    if (next === '/' || name.length > 9) continue;
    const lower = name.toLowerCase();
    if (lower === 'plaintext') {
      // All that follows is text.
      swap(i, n, LT_OR_AMP, AS_TEXT);
      break;
    }
    const kind = RAW_TEXT.get(lower);
    if (kind === undefined) continue;
    let close = closing(lower, i);
    if (lower === 'script' && !plainScripts) {
      if (nextEscape !== -1 && nextEscape < i) nextEscape = html.indexOf('<!--', i);
      const end = scriptEnd(html, close, nextEscape);
      if (end === -1) plainScripts = true;
      else close = end;
    }
    // With no end tag, only the tag counts, and what follows is read as markup.
    if (close === -1) continue;
    if (kind === 'hidden') swap(i, close, LT, STAND_INS);
    else swap(i, close, kind === 'text' ? LT : LT_OR_AMP, AS_TEXT);
    i = close;
  }
  if (copied === 0) return html;
  pieces.push(html.slice(copied));
  return pieces.join('');
}

const BLOCK_TAGS = new Set(
  (
    'address article aside blockquote br caption center dd div dl dt fieldset figcaption figure footer form ' +
    'h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tbody tfoot thead tr ul'
  ).split(' '),
);
const INLINE_TAGS = new Set(
  (
    'a abbr b bdi bdo big cite code data del dfn em font i ins kbd label mark q s samp small span strike ' +
    'strong sub sup time tt u var wbr o:p'
  ).split(' '),
);

const INVISIBLE_CHARS = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200d\u2060-\u2064\ufeff]/g;
const SPACES = /[ \t\f\v\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+/g;

/** Collapses spaces, trims lines, keeps at most one empty line in a row. */
export function tidyText(text: string): string {
  return text
    .replace(INVISIBLE_CHARS, '')
    .replace(/\r\n?/g, '\n')
    .replace(SPACES, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The spaces of HTML: they end a tag's name, an attribute and a value without quotes. */
const HTML_SPACE = '[ \\t\\n\\r\\f]';
/** An attribute's name, as browsers read it: it may start with "=" and hold quotes. */
const ATTRIBUTE_NAME = '[^ \\t\\n\\r\\f/<>][^ \\t\\n\\r\\f/<>=]*';
/** A value without quotes: it ends at a space or ">", and may hold quotes ('align=center"'). */
const UNQUOTED_VALUE = `[^ \\t\\n\\r\\f<>"'][^ \\t\\n\\r\\f<>]*`;
/**
 * One attribute, as browsers read it: a name, then perhaps "=" and a value. A quote opens a value
 * only right after the "=" (and spaces), and a quoted value may hold ">" ('alt="Step 1 > Step 2"');
 * any other quote is a plain character ('<td align="center"">' ends at its first ">").
 */
const TAG_ATTRIBUTE = `${ATTRIBUTE_NAME}(?:${HTML_SPACE}*=${HTML_SPACE}*(?:"[^"]*"|'[^']*'|${UNQUOTED_VALUE})?)?`;
/**
 * The attributes of a tag, up to its ">". The lookahead and the reference back to what it read
 * take them in one pass that never goes back, so a long tag with no ">" fails in linear time. A
 * quote after "=" that is never closed is read as a plain character: the tag ends at the next ">".
 */
const TAG_ATTRIBUTES = `(?=(?<attributes>(?:[ \\t\\n\\r\\f/]+|${TAG_ATTRIBUTE})*))\\k<attributes>`;

/**
 * One token of HTML: a tag, a character reference, or a run of source whitespace.
 * A tag name and the rest of the tag can't overlap, so a "<" followed by a long
 * run of letters is read once. "<" followed by anything else ("< 3", "<482910>")
 * is text, as in browsers.
 */
const HTML_TOKEN = new RegExp(
  `<(?:(\\/?)([a-zA-Z][a-zA-Z0-9:-]*)(?:[^<>a-zA-Z0-9:-]${TAG_ATTRIBUTES})?|[!?/][^<>]*)>` +
    '|&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]{1,31}(?=;));?' +
    `|&(${LEGACY_REFERENCE_NAMES.join('|')})|[ \\t\\n\\r\\f]+`,
  'g',
);

/** The text of HTML whose comments and invisible elements are already gone. */
function visibleToText(visible: string): string {
  let pre = 0;
  const text = visible.replace(
    HTML_TOKEN,
    (
      token: string,
      slash: string | undefined,
      rawName: string | undefined,
      _attributes: string | undefined,
      entity: string | undefined,
      legacy: string | undefined,
    ) => {
      const first = token[0];
      if (first === '&') {
        const decoded = decodeTextEntity(token, entity, legacy);
        return pre === 0 && (decoded === '\n' || decoded === '\r' || decoded === '\t' || decoded === '\f') ? ' ' : decoded;
      }
      // Line breaks and indentation in the HTML source are one space on screen (but not in <pre>).
      if (first !== '<') return pre === 0 ? ' ' : token;
      if (!rawName) return ' ';
      const name = rawName.toLowerCase();
      if (name === 'pre') {
        pre = slash ? Math.max(0, pre - 1) : pre + 1;
        return '\n';
      }
      if (BLOCK_TAGS.has(name)) return '\n';
      if (INLINE_TAGS.has(name)) return '';
      return ' ';
    },
  );
  return tidyText(text);
}

/**
 * The words of an HTML email as plain text, laid out roughly the way a mail
 * app shows them: blocks and line breaks become new lines, table cells are
 * spaced apart, inline tags (b, span, a ...) leave no gap, and the line breaks
 * and indentation of the HTML source become single spaces. Reads at most the
 * first 1,000,000 characters.
 */
export function htmlToText(html: string): string {
  if (typeof html !== 'string') throw wrongInput('htmlToText()', 'the HTML as a string', html);
  if (!html) return '';
  return visibleToText(stripInvisible(normalizeTags(html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html)));
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/** One link found in an email or text message. */
export interface LinkInfo {
  /** The absolute http(s) address. */
  url: string;
  /** What the link says on screen (its text, or its image's alt text). Empty for a bare address in the text. */
  text: string;
  /** True when the link shows only an image, such as a logo; `text` is then the image's alt text. */
  image?: boolean;
}

/**
 * Characters that end an address written in text: spaces, quotes, angle brackets,
 * "…", invisible characters (zero-width spaces and joiners, the byte order mark, and the
 * marks, embeddings and isolates that set the direction of right-to-left text), and the
 * punctuation and letters of scripts written without spaces (Chinese, Japanese, Korean,
 * Thai), plus Arabic and Devanagari punctuation.
 * Limit: an address whose path really has such characters (a raw IRI) is cut
 * there; the percent-encoded form, which mail apps send, is read whole.
 */
const URL_STOP =
  '\\s<>"\'`\\u00ab\\u00bb\\u2026\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff\\u061c' +
  '\\u2018-\\u201f\\u060c\\u061b\\u061f\\u06d4\\u0964\\u0965' +
  '\\u0e00-\\u0e7f\\u1100-\\u11ff\\u2e80-\\u2fdf\\u3000-\\u303f\\u3040-\\u30ff\\u3100-\\u318f\\u31f0-\\u31ff' +
  '\\u3400-\\u4dbf\\u4e00-\\u9fff\\ua960-\\ua97f\\uac00-\\ud7ff\\uf900-\\ufaff\\ufe30-\\ufe4f\\uff00-\\uffef';

const BARE_URL = new RegExp(`\\bhttps?:\\/\\/[^${URL_STOP}]{1,8192}`, 'gi');

/**
 * Endings of the domains that a link written without http(s):// and without "www." may have:
 * the common ones, and those of link shorteners ("dub.sh", "rb.gy", "aka.ms", "forms.gle").
 * A "www." link may have any ending.
 */
const LINK_TLDS =
  'com|net|org|edu|gov|io|co|ai|app|dev|me|ly|to|gl|gd|gg|link|page|site|online|store|shop|xyz|info|biz|' +
  'club|live|tech|cloud|email|help|news|blog|top|pro|us|uk|ca|de|fr|es|it|nl|eu|in|au|br|ru|jp|cn|kr|tw|hk|' +
  'sg|my|id|ph|vn|th|tr|pl|se|no|dk|fi|cz|ch|at|be|pt|ie|nz|za|mx|ar|cl|pe|tv|cc|ws|im|la|fm|am|is|ua|ro|gr|' +
  'hu|sk|bg|hr|si|lt|lv|ee|rs|il|ae|sa|eg|ng|ke|pk|bd|lk|np|kz|ma|qa|' +
  'sh|gy|ms|gle|so|fyi|li|ac|run|one|zone|space|today|world|life|website|tools|network|digital|works|events|social|chat|museum';

/** A domain as a link written without http(s):// may start with: "www." with any ending, else one of LINK_TLDS. */
const SCHEMELESS_HOST = `(?:www\\.(?:[a-z0-9-]{1,63}\\.){0,5}[a-z0-9-]{1,63}\\.[a-z]{2,63}|(?:[a-z0-9-]{1,63}\\.){1,6}(?:${LINK_TLDS}))(?![a-z0-9-])`;

const SCHEMELESS_URL = new RegExp(`(?<![\\w@.:/%+-])${SCHEMELESS_HOST}(?::\\d{2,5})?(?:\\/[^${URL_STOP}]{0,2048})?`, 'gi');

const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
const TRAILING_PUNCTUATION = '.,;:!?\'">';

/**
 * Takes trailing punctuation off an address found in text, keeping balanced
 * brackets. "_", "~" and "*" stay: they are valid at the end of a token.
 * Returns undefined for an address shortened with "...", which is not a real link.
 */
function trimUrl(raw: string): string | undefined {
  const counts: Record<string, number> = { '(': 0, ')': 0, '[': 0, ']': 0, '{': 0, '}': 0 };
  for (const ch of raw) if (ch in counts) counts[ch] = (counts[ch] as number) + 1;
  let end = raw.length;
  for (;;) {
    const last = raw[end - 1];
    if (last === undefined) break;
    if (TRAILING_PUNCTUATION.includes(last)) {
      end--;
      continue;
    }
    const opener = CLOSERS[last];
    if (opener !== undefined && (counts[last] as number) > (counts[opener] as number)) {
      counts[last] = (counts[last] as number) - 1;
      end--;
      continue;
    }
    break;
  }
  if (raw.slice(end).includes('...')) return undefined;
  return raw.slice(0, end);
}

function cleanHref(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const url = decodeEntities(raw).replace(/[\t\n\r]/g, '').trim();
  if (url.length > 8192 || !/^https?:\/\/[^\s/?#]/i.test(url)) return undefined;
  return url;
}

function inlineText(html: string): string {
  return visibleToText(html).replace(/\s+/g, ' ');
}

/** Where the ")" that closes an address in "(...)" is, skipping balanced pairs inside it; -1 if none. */
function closingParen(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

type AddLink = (url: string | undefined, text: string, image?: boolean) => void;

/** The text of a Markdown link "[text](", given where its "]" is. */
function markdownLabel(text: string, bracket: number): string {
  const piece = text.slice(Math.max(0, bracket - 300), bracket);
  const open = piece.lastIndexOf('[');
  return open === -1 ? '' : tidyText(piece.slice(open + 1)).replace(/\s+/g, ' ');
}

/** Adds the http(s) addresses written out in text, including Markdown "[text](url)" links. */
function addTextLinks(text: string, add: AddLink): void {
  const bare = BARE_URL;
  bare.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = bare.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    if (text[start - 1] === '(' && text[start - 2] === ']') {
      // "[Verify](https://...)": the address ends at the ")" that closes it.
      const close = closingParen(raw);
      if (close !== -1) {
        add(cleanHref(raw.slice(0, close)), markdownLabel(text, start - 2));
        bare.lastIndex = start + close + 1;
        continue;
      }
    } else if (text[start - 1] === '[') {
      // "[https://...](https://...)": the address shown, then the one inside the parentheses.
      const split = raw.indexOf('](');
      const close = split === -1 ? -1 : closingParen(raw.slice(split + 2));
      if (close !== -1) {
        const label = raw.slice(0, split);
        // The label is an address too: it shows nothing more than the address itself.
        add(cleanHref(raw.slice(split + 2, split + 2 + close)), '');
        add(cleanHref(trimUrl(label)), '');
        bare.lastIndex = start + split + 2 + close + 1;
        continue;
      }
    }
    // An address shortened for display ("https://app.example/verify?t=8f2c…") is not a real link.
    if (text[start + raw.length] === '\u2026') continue;
    add(cleanHref(trimUrl(raw)), '');
  }
}

/**
 * Adds links written without http(s)://, as text messages often do: "www.acme.app/m/x" (a
 * "www." link may have any ending), and a domain with a common ending or a link shortener's
 * and a path: "bit.ly/3xYz9Q", "dub.sh/x7Kp2Q", "acme.app/m/Zx81kq". A bare domain needs a
 * path, so "acme.example" in a signature is not taken for a link. They come back as https://
 * addresses.
 */
function addSchemelessLinks(text: string, add: AddLink): void {
  for (const match of text.matchAll(SCHEMELESS_URL)) {
    if (text[(match.index ?? 0) + match[0].length] === '\u2026') continue;
    const url = trimUrl(match[0]);
    if (url === undefined) continue;
    const slash = url.indexOf('/');
    if (!/^www\./i.test(url) && (slash === -1 || url.length - slash < 3)) continue;
    add(cleanHref(`https://${url}`), '');
  }
}

// A tag's name ends at a space, "/" or ">", as browsers read it: <a-b> and <a.b> are no anchors.
const ANCHOR_OPEN = new RegExp(`<a(?=[ \\t\\n\\r\\f/>])${TAG_ATTRIBUTES}>`, 'gi');
const ANCHOR_CLOSE = /<\/a[ \t\n\r\f/>]/gi;
const IMAGE_TAG = new RegExp(`<img(?=[ \\t\\n\\r\\f/>])${TAG_ATTRIBUTES}>`, 'gi');
const IMAGE_OPEN = /<img[ \t\n\r\f/>]/i;
/** One part of a tag's attributes, read as TAG_ATTRIBUTE reads it: spaces, or a name and its value. */
const ATTRIBUTE_PART = new RegExp(
  `[ \\t\\n\\r\\f/]+|(${ATTRIBUTE_NAME})(?:${HTML_SPACE}*=${HTML_SPACE}*(?:"([^"]*)"|'([^']*)'|(${UNQUOTED_VALUE}))?)?`,
  'y',
);

/**
 * The value of a tag's first attribute with this name (in any letter case), as browsers read it:
 * "" when it has no value, undefined when the tag has no such attribute. A "<" or ">" in it,
 * which normalizeTags() stood in for, is given back.
 */
function attributeValue(tag: string, name: string): string | undefined {
  const part = ATTRIBUTE_PART;
  part.lastIndex = /^<\/?[a-zA-Z][a-zA-Z0-9:-]*/.exec(tag)?.[0].length ?? 1;
  for (let m = part.exec(tag); m !== null && m[0] !== ''; m = part.exec(tag)) {
    if (m[1] !== undefined && m[1].toLowerCase() === name) return (m[2] ?? m[3] ?? m[4] ?? '').replace(STOOD_IN, (ch) => (ch === TAG_LT ? '<' : '>'));
  }
  return undefined;
}

/**
 * Every link in an email, in order (at most 500 links, from the first 1,000,000 characters of
 * HTML and the first 200,000 characters of text and of the words in the HTML): the links of the
 * HTML part (with their text), then addresses written out in the text part, then those written
 * out in the words of the HTML. Each address appears once. Links that browsers don't show are
 * skipped: in HTML comments, <style>, <script>, <template> and the like. In text without an HTML
 * part and without any http(s) address (a text message, say), "www." links and
 * domain/path links with a common ending, such as "bit.ly/3xYz9Q", count too, as https://
 * addresses.
 * Pass `{ html, text }` (a `subject` in it is ignored, so `{ subject, html, text }` works too),
 * or one string: HTML when it has an HTML tag (such as <p> or <a>), else text.
 */
export function extractLinks(input: string | { subject?: string | null; html?: string | null; text?: string | null }): LinkInfo[] {
  const parts = messageParts(input, 'extractLinks()', 'the HTML or text as a string, or { html, text }');
  const found = new Map<string, LinkInfo>();
  const add: AddLink = (url, text, image = false) => {
    if (url === undefined) return;
    const existing = found.get(url);
    if (existing) {
      if (existing.image && !image && text) {
        // The same address as a text link too: that text says more than a logo's alt text.
        existing.text = text;
        delete existing.image;
      } else if (!existing.text && text) existing.text = text;
      return;
    }
    if (found.size < MAX_LINKS) found.set(url, image ? { url, text, image: true } : { url, text });
  };

  const rawHtml = parts.html;
  const html = rawHtml ? stripInvisible(normalizeTags(rawHtml.length > MAX_HTML_CHARS ? rawHtml.slice(0, MAX_HTML_CHARS) : rawHtml)) : '';
  if (html) {
    const opens: Array<{ start: number; end: number; tag: string }> = [];
    ANCHOR_OPEN.lastIndex = 0;
    for (let m = ANCHOR_OPEN.exec(html); m !== null; m = ANCHOR_OPEN.exec(html)) {
      opens.push({ start: m.index, end: m.index + m[0].length, tag: m[0] });
    }
    // Every "</a" that closes an anchor, found once, so each link's text is cut in linear time.
    const closes: number[] = [];
    ANCHOR_CLOSE.lastIndex = 0;
    for (let m = ANCHOR_CLOSE.exec(html); m !== null; m = ANCHOR_CLOSE.exec(html)) closes.push(m.index);
    let closeIndex = 0;
    opens.forEach((open, i) => {
      while (closeIndex < closes.length && (closes[closeIndex] as number) < open.end) closeIndex++;
      const href = attributeValue(open.tag, 'href');
      if (href === undefined) return;
      const close = closes[closeIndex];
      // A link's text ends at its "</a>", or where the next link starts if that comes first.
      let limit = Math.min(close ?? open.end, opens[i + 1]?.start ?? html.length, open.end + LINK_HTML_CHARS);
      if (limit === open.end + LINK_HTML_CHARS) {
        // Not in the middle of a tag: it would be read as text.
        const lt = html.lastIndexOf('<', limit - 1);
        if (lt >= open.end && !html.slice(lt, limit).includes('>') && /[a-zA-Z/!?]/.test(html[lt + 1] ?? '')) limit = lt;
      }
      const inner = close === undefined ? '' : html.slice(open.end, limit);
      let text = inlineText(inner);
      let image = false;
      if (!text && IMAGE_OPEN.test(inner)) {
        image = true;
        for (const img of inner.matchAll(IMAGE_TAG)) {
          const alt = attributeValue(img[0], 'alt');
          if (alt === undefined) continue;
          text = tidyText(decodeEntities(alt)).replace(/\s+/g, ' ');
          break;
        }
      }
      add(cleanHref(href), text, image);
    });
  }

  const ownText = parts.text.slice(0, MAX_SCAN_CHARS);
  addTextLinks(ownText, add);
  if (html) addTextLinks(visibleToText(html).slice(0, MAX_SCAN_CHARS), add);
  if (!html && ownText && !/https?:\/\//i.test(ownText)) addSchemelessLinks(ownText, add);
  return [...found.values()];
}

/**
 * @internal Links written without http(s):// in a text that has an http(s) address too (such as
 * "bit.ly/3xYz9Q" next to a help link): extractLinks() doesn't take them there, but a text
 * message's { match } or { host } can still pick one. In order, each once, as https:// addresses.
 */
export function unreadSchemelessLinks(text: string): LinkInfo[] {
  const scanned = text.slice(0, MAX_SCAN_CHARS);
  if (!/https?:\/\//i.test(scanned)) return [];
  const found = new Map<string, LinkInfo>();
  // Not the http(s) addresses, nor parts of them.
  addSchemelessLinks(scanned.replace(BARE_URL, ' '), (url) => {
    if (url !== undefined && !found.has(url) && found.size < MAX_LINKS) found.set(url, { url, text: '' });
  });
  return [...found.values()];
}

/** Options for picking one link. */
export interface LinkOptions {
  /**
   * Only a link whose address or text contains this text (any case) or matches
   * this regular expression. The first such link is returned.
   */
  match?: TextMatcher;
  /**
   * Only links to this host or its subdomains, for example "example.com". It may
   * have a port ("localhost:3000"); a scheme or path in it is ignored. Without `match`, the
   * link there that most looks like a verification link wins, else the first one there that
   * isn't a footer link (unsubscribe, help, terms...): a footer link is picked only when it
   * also looks like a verification link. The host's own name doesn't make a footer or social
   * link ("support.example.com" works). To take a footer link, pick it with `match`.
   */
  host?: string;
}

/** Link text that asks to verify, confirm, sign in, reset a password, accept an invite... */
const LINK_TEXT_STRONG =
  /(?<![a-z])(?:verif|v[eé]rif|confirm|activat|validat|magic|log[ -]?in|sign[ -]?in|sign[ -]?up|regist(?:er|ration)|reset|(?:set|change|update|create|choose|pick)(?: up)?(?: a| your| my)?(?: new)? password|new password|accept|join|approve|authori[sz]e|(?:it|this) was me|claim|unlock|view (?:the |your )?invit|recover|subscribe me|yes,? subscribe)/i;
/** Link text that only says "go on": it wins over nothing, but not over a verify button. */
const LINK_TEXT_WEAK = /(?<![a-z])(?:get started|continue|finish|complete|open|access)/i;
const LINK_URL_GOOD =
  /(?<![a-z])(?:verif|confirm|activat|validat|magic|login|log-in|signin|sign-in|sign_in|signup|sign-up|regist|auth|token|reset|password|invit|accept|join|onboard|otp|callback|approve)/i;
/** Footer links: unsubscribe, preferences, legal pages, help, "view in browser". */
const FOOTER_LINK =
  /(?<![a-z])(?:unsubscri|opt-?out|preferences|manage (?:your |my )?(?:email|subscription|notification)s?|subscription|privacy|terms|legal|cookie|policy|help|support|faq|contact|careers|(?:view|open|read|see)(?: (?:it|this|the|our))?(?: (?:email|message|newsletter|mail))? (?:in|on) (?:your |a |the )?(?:web ?)?browser|(?:view|read)(?: it| this)?(?: email| message)? online|web ?version|browser version|online version|web ?page)/i;
const SOCIAL_LINK =
  /(?<![a-z])(?:facebook|twitter|x\.com\/|linkedin|instagram|youtube|tiktok|pinterest|discord|reddit|threads\.net|github\.com|apps\.apple\.com|play\.google\.com)/i;
/** Mailchimp's own footer pages; its /track/click and /subscribe/confirm links are judged by their text. */
const LINK_URL_BAD = /list-manage\.com\/(?:unsubscribe|profile|about|vcard)|mailchimp\.com\/(?:monkey-rewards|legal)/i;
const IMAGE_URL = /\.(?:png|jpe?g|gif|svg|webp|bmp|ico)(?:[?#]|$)/i;
/** A long random-looking value in the query, often the one-time token (utm_ values don't count). */
const TOKEN_PARAM = /[?&#](?!utm_)[\w.-]+=[\w%.~-]{16,}/;

function decodedUrl(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

/** A long run of letters, digits and "-_.~%" in a link (not a host: those come right after "://"). */
const URL_RUN = /(?<![\w%.~-])(?<!:\/\/)[\w%.~-]{16,}(?![\w%.~-])/g;

/** 0 for a digit, 1 for a lower-case letter, 2 for a capital. */
function charKind(char: string): number {
  return char <= '9' ? 0 : char >= 'a' ? 1 : 2;
}

/**
 * True for a run that looks random, as a token does: it changes between lower case, capitals and
 * digits at almost every other character ("kq8Zr3Yp1WbN5-OtPa7"), or is capitals with digits.
 * Words change far less often ("ResetPasswordConfirmation", "account-verification-step2").
 */
function looksRandom(run: string): boolean {
  const chars = run.replace(/[^a-z0-9]/gi, '');
  if (chars.length < 16) return false;
  let changes = 0;
  for (let i = 1; i < chars.length; i++) if (charKind(chars[i] as string) !== charKind(chars[i - 1] as string)) changes++;
  return changes >= 0.4 * (chars.length - 1) || /^(?=.*\d)(?=.*[A-Z])[A-Z\d]+$/.test(chars);
}

/**
 * The decoded address without the parts that look random: a tracker's or a one-time token in
 * the path, query or fragment. Words in those, such as "otp" or "help" in "…WbN5-OtPa7…" by
 * chance, say nothing about the link; parameter names ("token="), path words ("/verify/"), hosts
 * and a destination address written out in the link stay.
 */
function meaningfulUrl(url: string): string {
  return decodedUrl(url).replace(URL_RUN, (run) => (looksRandom(run) ? '' : run));
}

/** "Confirm your subscription" is the button of a double opt-in, not a footer link. */
function isFooterText(value: string): boolean {
  if (!FOOTER_LINK.test(value)) return false;
  if (!/(?<![a-z])(?:confirm|verif|activat)/i.test(value)) return true;
  return FOOTER_LINK.test(value.replace(/subscriptions?/gi, ' '));
}

function isFooterLink(link: LinkInfo, url: string): boolean {
  return isFooterText(link.text) || isFooterText(url) || LINK_URL_BAD.test(url);
}

function trackerKey(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return url;
  }
}

/**
 * Click trackers (SendGrid, Mailchimp, Customer.io ...) send every link through one
 * address with a long token in the query. Those tokens say nothing about the link.
 */
function trackerKeys(links: readonly LinkInfo[]): Set<string> {
  const counts = new Map<string, number>();
  for (const link of links) {
    if (!TOKEN_PARAM.test(link.url)) continue;
    const key = trackerKey(link.url);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count >= 2).map(([key]) => key));
}

/**
 * The address a link is judged by: without the random parts (see meaningfulUrl), and, when the
 * caller named a host, without that host. Every link looked at is on it, so its name says nothing
 * about which one is meant: "support" in support.acme.example makes none of its links a footer
 * link. A subdomain in front of it stays ("help." in help.acme.example).
 */
function judgedUrl(url: string, namedHost: string | undefined): string {
  if (namedHost === undefined) return meaningfulUrl(url);
  try {
    const parsed = new URL(url);
    const own = parsed.hostname.toLowerCase();
    const sub = own === namedHost ? '' : own.endsWith(`.${namedHost}`) ? own.slice(0, -namedHost.length - 1) : own;
    return meaningfulUrl(`${parsed.protocol}//${sub}${parsed.pathname}${parsed.search}${parsed.hash}`);
  } catch {
    return meaningfulUrl(url);
  }
}

function linkScore(link: LinkInfo, trackers: ReadonlySet<string>, namedHost: string | undefined): number {
  const url = judgedUrl(link.url, namedHost);
  let score = 0;
  if (LINK_TEXT_STRONG.test(link.text)) score += 5;
  else if (LINK_TEXT_WEAK.test(link.text)) score += 2;
  if (LINK_URL_GOOD.test(url)) score += 4;
  if (isFooterLink(link, url) || SOCIAL_LINK.test(link.text) || SOCIAL_LINK.test(url)) score -= 8;
  if (IMAGE_URL.test(link.url)) score -= 8;
  if (link.image) score -= 3;
  if (TOKEN_PARAM.test(link.url) && !trackers.has(trackerKey(link.url))) score += 2;
  return score;
}

function wantedHost(host: string): { hostname: string; port?: string } | undefined {
  let value = host.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  value = (value.split(/[/?#]/)[0] ?? '').replace(/^\*?\./, '');
  if (!value) return undefined;
  try {
    const parsed = new URL(`http://${value}`);
    if (parsed.port) return { hostname: parsed.hostname, port: parsed.port };
    // new URL() drops a port that is the default one: "localhost:80".
    return /:\d+$/.test(value) ? { hostname: parsed.hostname, port: '80' } : { hostname: parsed.hostname };
  } catch {
    return { hostname: value };
  }
}

/** True when the link is on `host` (or a subdomain of it, and on its port when one is given). @internal */
export function hostMatches(url: string, host: string): boolean {
  let link: URL;
  try {
    link = new URL(url);
  } catch {
    return false;
  }
  const wanted = wantedHost(host);
  if (!wanted) return false;
  const hostname = link.hostname.toLowerCase();
  if (hostname !== wanted.hostname && !hostname.endsWith(`.${wanted.hostname}`)) return false;
  if (wanted.port === undefined) return true;
  const port = link.port || (link.protocol === 'https:' ? '443' : link.protocol === 'http:' ? '80' : '');
  return port === wanted.port;
}

/**
 * Why { host } alone picked none of the `count` links on `host`: each looks like a footer link,
 * and { host } alone never picks one of those (see pickLink). For error messages; `sentence`
 * starts it with a capital. @internal
 */
export function footerOnHostNote(count: number, host: string, sentence = false): string {
  const its = sentence ? 'Its' : 'its';
  return count === 1
    ? `${its} link on ${host} looks like a footer link (unsubscribe, help, terms and such), which { host } alone never picks`
    : `${its} ${count} links on ${host} look like footer links (unsubscribe, help, terms and such), which { host } alone never picks`;
}

/**
 * Picks the link a test most likely wants. With `match`, the first link that fits
 * (and `host`, if given). Otherwise the link that most looks like a verification,
 * sign-in, reset or invite link; footer (unsubscribe, privacy, help...), social and
 * image-only links count against a link. When no link looks like one:
 * - with `host`, the first link on that host that isn't a footer, social or image link
 *   (a social or image link only if nothing else is there; never a footer link). The host's
 *   own name doesn't count: "support" in support.acme.example makes none of its links a footer link;
 * - without it, the one link that is neither a footer, social nor image link, if
 *   there is exactly one such link.
 *
 * `partial` is for the package's own use: the message was probably cut short, so
 * the link it is about may be missing. Then neither fallback guesses; only a link
 * that looks like a verification or sign-in link (or fits `match`) is returned.
 */
export function pickLink(links: readonly LinkInfo[], options: LinkOptions & { partial?: boolean } = {}): LinkInfo | null {
  checkLinkOptions(options);
  let pool = links;
  let namedHost: string | undefined;
  if (options.host !== undefined) {
    const host = options.host;
    pool = pool.filter((link) => hostMatches(link.url, host));
    namedHost = wantedHost(host)?.hostname;
  }
  if (options.match !== undefined) {
    const matcher = options.match;
    return pool.find((link) => matchesText(link.url, matcher) || matchesText(link.text, matcher)) ?? null;
  }
  const trackers = trackerKeys(links);
  let best: LinkInfo | null = null;
  let bestScore = 0;
  const neutral: LinkInfo[] = [];
  for (const link of pool) {
    // In a message that was probably cut short, the link meant may be in the part that is gone:
    // only a link that says what it is can win, not one that only says "go on" or has a token.
    if (options.partial && !LINK_TEXT_STRONG.test(link.text) && !LINK_URL_GOOD.test(judgedUrl(link.url, namedHost))) continue;
    const score = linkScore(link, trackers, namedHost);
    if (score > bestScore) {
      best = link;
      bestScore = score;
    }
    if (score >= 0) neutral.push(link);
  }
  if (best) return best;
  if (options.partial) return null;
  if (options.host !== undefined) {
    return neutral[0] ?? pool.find((link) => !isFooterLink(link, judgedUrl(link.url, namedHost))) ?? null;
  }
  return neutral.length === 1 ? (neutral[0] as LinkInfo) : null;
}

function isLinkList(input: unknown): input is readonly LinkInfo[] {
  return Array.isArray(input);
}

/**
 * A string is read as HTML when it has a tag of an HTML element (or a comment or doctype). Other
 * words in angle brackets are text: an address ("<help@acme.example>", "<https://...>") or a code
 * ("<K7QX9P>").
 */
const LOOKS_LIKE_HTML =
  /<!--|<!doctype\s|<\/?(?:a|abbr|address|area|article|aside|b|base|bdi|bdo|big|blockquote|body|br|button|caption|center|cite|code|col|colgroup|dd|del|details|dfn|div|dl|dt|em|embed|fieldset|figcaption|figure|font|footer|form|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|legend|li|link|main|map|mark|meta|nav|noscript|o:p|object|ol|optgroup|option|p|picture|pre|q|s|samp|script|section|select|small|source|span|strike|strong|style|sub|summary|sup|svg|table|tbody|td|textarea|tfoot|th|thead|time|title|tr|tt|u|ul|v:[a-z]+|var|video|wbr)(?=[\s/>])[^<>]*>/i;

/** The error for a helper given the wrong kind of input. */
function wrongInput(method: string, wanted: string, value: unknown): QuickInboxError {
  return new QuickInboxError(`${method} takes ${wanted}, got ${describeKind(value)}.`, { code: 'INVALID_ARGUMENT' });
}

/** A message given as one string (HTML when it has an HTML tag, else text) or as { subject, html, text }. */
function messageParts(input: unknown, method: string, wanted: string): { subject: string; html: string; text: string } {
  if (typeof input === 'string') return LOOKS_LIKE_HTML.test(input) ? { subject: '', html: input, text: '' } : { subject: '', html: '', text: input };
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw wrongInput(method, wanted, input);
  const parts = { subject: '', html: '', text: '' };
  for (const name of ['subject', 'html', 'text'] as const) {
    const value = (input as Record<string, unknown>)[name];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') throw new QuickInboxError(`${method} takes "${name}" as a string, got ${describeKind(value)}.`, { code: 'INVALID_ARGUMENT' });
    parts[name] = value;
  }
  return parts;
}

/** Checks the options of findLink(), getLink() and the link waits. @internal */
export function checkLinkOptions(options: LinkOptions): void {
  checkMatcher(options.match, 'match');
  const host = options.host;
  if (host !== undefined && (typeof host !== 'string' || wantedHost(host) === undefined)) {
    throw new QuickInboxError(`"host" must be a host name, such as "app.example" or "localhost:3000", got ${describeKind(host)}.`, { code: 'INVALID_ARGUMENT' });
  }
}

/**
 * The verification, sign-in, reset or invite link in a message you already have, or null. It
 * looks among the links extractLinks() gives (at most 500 links, from the first 1,000,000
 * characters of HTML and the first 200,000 characters of text and of the words in the HTML).
 * Pass the HTML or text as a string, `{ html, text }` (a `subject` in it is ignored, so
 * `{ subject, html, text }` works too), or links from extractLinks(). With `match`: the first
 * link whose address or text matches (on `host`, if given too). With `host`: the link on that
 * host that most looks like a verification link, else the first one on it that isn't a footer,
 * social or image link (a social or image link only when nothing else is there; never a
 * footer link). The host's own name doesn't count: { host: 'support.acme.example' } finds the
 * links there.
 *
 * @example
 * findLink('<a href="https://app.example/verify?t=9f2">Confirm</a>'); // 'https://app.example/verify?t=9f2'
 * findLink({ text: email.text }, { host: 'app.example' });
 */
export function findLink(
  input: string | { subject?: string | null; html?: string | null; text?: string | null } | readonly LinkInfo[],
  options: LinkOptions = {},
): string | null {
  const opts = optionsOf(options, 'findLink()', "{ host: 'app.example' }");
  let links: readonly LinkInfo[];
  if (isLinkList(input)) {
    links = input.map((link: unknown) => {
      const bad = (message: string): QuickInboxError => new QuickInboxError(message, { code: 'INVALID_ARGUMENT' });
      if (link === null || typeof link !== 'object' || Array.isArray(link)) {
        throw bad(`findLink() takes links as extractLinks() gives them ({ url, text }), and one is ${describeKind(link)}.`);
      }
      const { url, text } = link as { url?: unknown; text?: unknown };
      if (typeof url !== 'string') throw bad(`Each link given to findLink() needs its "url" as a string, and one has ${describeKind(url)}.`);
      if (text !== undefined && text !== null && typeof text !== 'string') {
        throw bad(`The "text" of each link given to findLink() must be a string, and one has ${describeKind(text)}.`);
      }
      return typeof text === 'string' ? (link as LinkInfo) : { ...(link as LinkInfo), text: '' };
    });
  } else {
    const { html, text } = messageParts(input, 'findLink()', 'the HTML or text as a string, { html, text }, or links from extractLinks()');
    links = extractLinks({ html, text });
  }
  return pickLink(links, opts)?.url ?? null;
}

// ---------------------------------------------------------------------------
// One-time codes
// ---------------------------------------------------------------------------

/** Options for finding a one-time code. */
export interface CodeOptions {
  /**
   * How long the code is: an exact number of characters, or a range. Dashes don't count, so
   * "ABCD-1234" is 8 characters long.
   * Default: 4 to 8 characters, or 4 to 12 with `{ alphanumeric: true }`. A range with
   * only `min` or only `max` keeps the default for its other end. A code with letters is
   * found longer than 12 characters when you ask for that, up to 64 between two dashes. It is
   * read whole, up to 8 groups ("4F2A-9BC1-77DE-0A1B-C3D4" is 20 characters, never "C3D4"),
   * without a label or a short prefix in front ("OTP-K7QX9P" and "FB-K7QX9P" give "K7QX9P")
   * or a word after a code in capitals ("K7QX9P-valid" gives "K7QX9P").
   */
  length?: number | { min?: number; max?: number };
  /**
   * Your own pattern, for unusual formats. The capture group named `code`, else
   * the first capture group, else the whole match is the code. It is tried on the
   * text as it is, then on a normalized copy (Unicode NFKC, so full-width "：" is
   * ":", and digits of every script as 0-9).
   */
  pattern?: RegExp;
  /**
   * Also accept codes with letters anywhere in the message, like "K7QX9P" or
   * "AB12-CD34", codes with lower-case letters ("k7qx9p"), and codes of capital letters
   * only ("KQXMPT") right after a word like "code:". Without it, a code of capital letters
   * and digits ("K7QX9P") is still found right after a word like "verification code:";
   * codes with lower-case letters, or of letters only, need this option.
   */
  alphanumeric?: boolean;
}

/** One piece of text to look in, such as an email's subject or body. */
export interface CodeSource {
  text: string;
  /** Subjects get a small bonus: apps often put the code there too. */
  kind?: 'subject' | 'body';
}

/** Checks the options of findCode(), getCode() and the code waits. @internal */
export function checkCodeOptions(options: CodeOptions): void {
  const { length, pattern, alphanumeric } = options;
  if (pattern !== undefined && !(pattern instanceof RegExp)) {
    throw new QuickInboxError(`"pattern" must be a regular expression, such as /code: (\\w+)/, got ${describeKind(pattern)}.`, { code: 'INVALID_ARGUMENT' });
  }
  checkFlag(alphanumeric, 'alphanumeric');
  if (length === undefined) return;
  const count = (value: unknown): boolean => typeof value === 'number' && Number.isInteger(value) && value > 0;
  const range = length !== null && typeof length === 'object' && !Array.isArray(length) ? (length as { min?: unknown; max?: unknown }) : undefined;
  const fits = typeof length === 'number' ? count(length) : range !== undefined && (range.min === undefined || count(range.min)) && (range.max === undefined || count(range.max));
  if (!fits) {
    throw new QuickInboxError(`"length" must be a whole number of characters, such as 6, or a range such as { min: 6, max: 8 }, got ${describeKind(length)}.`, {
      code: 'INVALID_ARGUMENT',
    });
  }
  // Your own pattern decides the code by itself: a range that fits no code is no mistake then.
  if (pattern !== undefined) return;
  const { min, max } = lengthRange(length, alphanumeric === true);
  if (min <= max) return;
  let message: string;
  if (range?.min !== undefined && range.max !== undefined) {
    message = `"length" asks for codes of at least ${min} and at most ${max} characters, which no code can be: give the smaller number as "min".`;
  } else if (range?.min !== undefined) {
    message = `"length" asks for codes of at least ${min} characters, but without "max" a code has at most ${max}. Give "max" too, such as { min: ${min}, max: ${min} } for codes of exactly ${min}.`;
  } else {
    message = `"length" asks for codes of at most ${max} characters, but without "min" a code has at least ${min}. Give "min" too, such as { min: ${max}, max: ${max} } for codes of exactly ${max}.`;
  }
  throw new QuickInboxError(message, { code: 'INVALID_ARGUMENT' });
}

/**
 * The end of getCode()'s error: what to pass to find the code. With no options, every way; with
 * options, that no code fits them (named), and only the ways not tried yet. `example` is the
 * pattern to show. @internal
 */
export function codeTips(options: CodeOptions | null | undefined, example: string): string {
  options ??= {};
  const { length, pattern, alphanumeric } = options;
  if (pattern !== undefined) {
    return `No code fits the pattern ${String(pattern)} you passed: check that it matches the code as it is written in the message.`;
  }
  const letters = alphanumeric === true;
  const asked: string[] = [];
  if (length !== undefined) {
    const { min, max } = lengthRange(length, letters);
    asked.push(min === max ? `exactly ${min} characters` : `${min} to ${max} characters`);
  }
  if (letters) asked.push('letters allowed');
  const tips: string[] = [];
  if (!letters) tips.push('if the code has letters, pass { alphanumeric: true }');
  if (length === undefined) tips.push('for a code of another length pass { length: 6 }');
  tips.push(`for an unusual format pass { pattern: ${example} }`);
  const rest = tips.join('; ');
  const sentence = `${rest.charAt(0).toUpperCase()}${rest.slice(1)}.`;
  return asked.length === 0 ? sentence : `No code fits what was passed (${asked.join(', ')}). ${sentence}`;
}

/** What findCode() reads: a string (HTML when it has an HTML tag), { subject, html, text }, or a list of sources. */
function codeSourcesOf(input: unknown): CodeSource[] {
  if (Array.isArray(input)) {
    const bad = (message: string): QuickInboxError => new QuickInboxError(message, { code: 'INVALID_ARGUMENT' });
    for (const source of input as unknown[]) {
      if (source === null || typeof source !== 'object' || Array.isArray(source)) {
        throw bad(`findCode() takes sources as { text, kind }, and one is ${describeKind(source)}.`);
      }
      const { text, kind } = source as { text?: unknown; kind?: unknown };
      if (text !== undefined && text !== null && typeof text !== 'string') {
        throw bad(`The "text" of each source given to findCode() must be a string, and one has ${describeKind(text)}.`);
      }
      if (kind !== undefined && kind !== 'subject' && kind !== 'body') {
        throw bad(`The "kind" of each source given to findCode() must be 'subject' or 'body', and one has ${describeKind(kind)}.`);
      }
    }
    return input as CodeSource[];
  }
  const { subject, html, text } = messageParts(input, 'findCode()', 'the text or HTML as a string, or { subject, html, text }');
  // As an email reads them: its text, the words of its HTML when they differ, then its subject.
  const sources: CodeSource[] = [];
  if (text) sources.push({ text, kind: 'body' });
  const htmlText = htmlToText(html);
  if (htmlText && htmlText !== text) sources.push({ text: htmlText, kind: 'body' });
  if (subject) sources.push({ text: subject, kind: 'subject' });
  return sources;
}

type CandidateKind = 'digits' | 'grouped' | 'spaced' | 'boxes' | 'mixed' | 'letters';

interface Candidate {
  code: string;
  start: number;
  end: number;
  kind: CandidateKind;
  score: number;
  source: number;
  /** A code word is close by: with an explicit length, a lower score is enough then. */
  near: boolean;
}

const FILLER = '\u0001';

const NON_ASCII_DIGIT = /(?![0-9])\p{Nd}/gu;
const DECIMAL_DIGIT = /^\p{Nd}$/u;
const digitValues = new Map<number, string>();

/** The value of a decimal digit of any script (Bengali, Thai, Arabic-Indic, Devanagari ...). */
function digitValue(codePoint: number): string {
  let value = digitValues.get(codePoint);
  if (value === undefined) {
    // Unicode puts each script's digits 0 to 9 in a row: count back to the row's start.
    let first = codePoint;
    while (codePoint - first < 60 && DECIMAL_DIGIT.test(String.fromCodePoint(first - 1))) first--;
    value = String((codePoint - first) % 10);
    digitValues.set(codePoint, value);
  }
  return value;
}

/** Turns the digits of every script into 0-9. */
function asciiDigits(text: string): string {
  return text.replace(NON_ASCII_DIGIT, (digit) => digitValue(digit.codePointAt(0) as number));
}

/** Invisible formatting characters, bidi marks included, that can sit inside or next to a code. */
const FORMAT_CHARS = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/**
 * The text the code finder reads: NFKC (full-width forms become ASCII), no invisible
 * characters, hyphen-like dashes as "-" (&#8209; non-breaking hyphen, en dash, minus),
 * and the digits of every script as 0-9. Em dashes stay: they are sentence punctuation.
 */
function normalizeForCodes(text: string): string {
  return asciiDigits(text.normalize('NFKC').replace(FORMAT_CHARS, '').replace(/[\u2010-\u2013\u2212]/g, '-'));
}

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?';
const CURRENCY_SYMBOLS = '$€£¥₹₽₺₩₱₦฿₫₴₸₪₡₲₵₭₮₼₾';
const CURRENCY_CODES =
  'usd|eur|gbp|inr|chf|jpy|cny|rmb|rub|krw|ngn|thb|pln|sek|nok|dkk|myr|sgd|hkd|nzd|zar|brl|mxn|idr|vnd|aed|sar|' +
  'egp|kes|pkr|bdt|ils|czk|huf|uah|kzt|cop|ars|clp|aud|cad|qar|kwd|omr|bhd|jod|mad|tnd|npr|bgn|isk|ghs|tzs|ugx';
const CURRENCY_WORDS =
  'dollars?|euros?|rupees?|pounds?|yen|yuan|rubles?|roubles?|pesos?|reais|francs?|liras?|baht|ringgit|rand|naira|' +
  'dirhams?|riyals?|shillings?|zloty|forint|koruna|lei';
const US_STATE_NAMES =
  'Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|' +
  'Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|' +
  'Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|' +
  'Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|' +
  'West Virginia|Wisconsin|Wyoming';
const US_STATES =
  'AL|AK|AZ|AR|CA|CO|CT|DE|DC|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|' +
  'OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY';

/** Numbers that are never one-time codes: links, addresses, phone numbers, dates, times, money... */
const MASKS: RegExp[] = [
  new RegExp(`\\b(?:https?:\\/\\/|www\\.)[^${URL_STOP}]{1,8192}`, 'gi'),
  // Links written without http(s)://, with a path: "acme.app/m/482910", "dub.sh/482910".
  new RegExp(`(?<![\\w@.:/%+-])${SCHEMELESS_HOST}(?::\\d{2,5})?\\/[^${URL_STOP}]{1,2048}`, 'gi'),
  /(?<![\w.%+-])[\w.%+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){0,8}\.[a-z]{2,24}/gi,
  /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)|\d{2,4})[\s.-]\d{3,4}[\s.-]\d{3,4}(?![\d-])/g,
  /\+\d{8,15}(?!\d)/g,
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g,
  /\b\d{1,4}[./-]\d{1,2}[./-]\d{1,4}\b/g,
  new RegExp(`\\b${MONTH}\\s{1,3}\\d{1,2}(?:st|nd|rd|th)?,?\\s{1,3}\\d{4}\\b`, 'gi'),
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s{1,3}${MONTH},?\\s{1,3}\\d{4}\\b`, 'gi'),
  /\b\d{1,2}:\d{2}(?::\d{2})?\b/g,
  // Money: a symbol or currency code before the amount ("$25", "INR 2500", "Rs. 500.00", "CHF 2500")...
  // A currency code needs a space or a dot before the digits: "KR5241" or "RS47X1" may be a code,
  // and digits glued to letters ("Rs500") are never read as a numeric code anyway.
  new RegExp(`[${CURRENCY_SYMBOLS}]\\s?\\d[\\d,.]{0,20}|\\b(?:${CURRENCY_CODES}|rs|kr)(?:\\.\\s?|\\s)\\d[\\d,.]{0,20}`, 'gi'),
  /\b(?:TRY|PHP|RM|PEN|RON|LKR|Rp|SR|QR|KD|BD|Ksh)(?:\.\s?|\s)\d[\d,.]{0,20}/g,
  // ...or after it ("1299 €", "15000 ₽", "4500 JPY", "500元", "2500 rupees"); a currency written in
  // Latin letters needs a space before it ("1234TL" may be a code).
  new RegExp(
    `\\b\\d[\\d,.]{0,20}(?:\\s?(?:[${CURRENCY_SYMBOLS}]|руб|р\\.|грн|元|円|원|đ)|\\s(?:zł|kr|kč|ft|lei|tl|${CURRENCY_CODES}|${CURRENCY_WORDS})\\b)`,
    'gi',
  ),
  /\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/g,
  // Card and account numbers in groups: "4821 9012 3456 7890" is 16 digits, never a one-time code.
  /\b\d{3,4}(?:[ -]\d{3,4}){2,5}\b/g,
  /\b\d+(?:\.\d+)+\b/g,
  /\b\d+(?:\.\d+)?\s?%/g,
  // A US state and zip code, unless a code word comes right before it ("CODE ID 48291").
  new RegExp(`\\b(?:${US_STATE_NAMES}),?\\s{1,2}\\d{5}(?:-\\d{4})?\\b`, 'g'),
  new RegExp(`(?<!(?:[Cc][Oo][Dd][Ee]|[Oo][Tt][Pp]|[Pp][Ii][Nn])[\\s:]{1,3})\\b(?:${US_STATES})\\s{1,2}\\d{5}(?:-\\d{4})?\\b`, 'g'),
  /\b\d{1,6}\s{1,2}(?:[A-Z][a-z]{1,20}\s{1,2}){1,3}(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Way|Dr|Drive|Ln|Lane|Pkwy|Parkway|Ct|Court|Pl|Place|Sq|Square|Hwy|Highway|Suite|Ste)\b\.?/g,
  // Sizes: "600x400", "12px", "10 MB" ("10MB" is SIZE_IN_CAPITALS below). Case matters: "102DPI" may be a code.
  /\b(?:\d+x\d+|\d+(?:px|pt|em|rem|dpi|ms|kb|mb|gb))\b/g,
  /\b\d+\s(?:KB|MB|GB|kB)\b/g,
];

/**
 * A file size in capitals, "10MB". It is hidden like the masks above, unless it stands
 * alone on its line or comes right after "code:" or "code is": then it is a code, as
 * Steam Guard codes ("359GB") can be.
 */
const SIZE_IN_CAPITALS = /\b\d+(?:KB|MB|GB)\b/g;
const CODE_WORD_BEFORE = /(?:code|otp|pin)(?:\s{1,2}is)?[\s:]{1,3}$/i;

/** Latin letters, accented ones included (with the i flag, capitals too). */
const L = 'a-z\\u00df-\\u00f6\\u00f8-\\u024f';

/**
 * A word that is or ends in a code word: "code", and compounds such as Anmeldecode,
 * inlogcode, engångskod, bekreftelseskode, vahvistuskoodi, "kód". Not compounds that
 * name another kind of code: postcode, barcode, encode, Gutscheincode, kortingscode...
 */
const CODE_WORD_LATIN =
  '(?!(?:en|de|uni|op|geo|short|bar|qr|zip|post|pin|source|time|area|dress|colou?r)(?:codes?|kod))' +
  // A prefix of at least 3 letters ("Skoda" is no compound), then the code word with the
  // endings it takes in these languages ("Kodak" is no inflection).
  `(?:[${L}]{3,24})?` +
  '(?<!promo|promotion|promotional|voucher|korting|kortings|rabatt|rabat|gutschein|aktions|actie|coupon|kupon|' +
  'discount|gift|referral|tracking|country|länder|landes|fehler|error|status|cadeau|alennus|kampanj|kampanje|' +
  'postleit|post|zip|bar|qr)' +
  '(?:codes?|kod(?:u|unuz|un|unu|uyla|em|zie|y|ów|en|er|erna|e|ene|erne|enya|a|o|om|as|ą|s|i|in)?|' +
  'kood(?:i|isi|in|ia|inne|isa)?|kód(?:u|em|ot|ja|od|ját|om|ok)?)';

/**
 * Words that say a number is a one-time code, in the languages this package reads:
 * English, Spanish, Portuguese, French, Italian, German, Dutch, Swedish, Norwegian,
 * Danish, Finnish, Polish, Czech, Romanian, Turkish, Vietnamese, Indonesian, Russian,
 * Ukrainian, Greek, Hebrew, Arabic, Persian, Urdu, Hindi, Bengali, Thai, Chinese,
 * Japanese and Korean.
 */
const KEYWORDS = new RegExp(
  `(?<![${L}0-9])(?:` +
    `v[eé]rif[${L}]*|confirm[${L}]*|authent[${L}]*|activat[${L}]*|validat[${L}]*|passcodes?|passwords?|pass code|` +
    'otp|pin|mfa|2fa|2-step|two[- ]step|two[- ]factor|one[- ]?time|security|token|log[ -]?in|sign[ -]?in|sign[ -]?up|' +
    'login|signin|access|c[oó]digos?|codice|codul|clave|contrase[nñ]a|senha|mot de passe|' +
    `best[aä]tigung[${L}]*|passwort|kennwort|wachtwoord|passord|l[oö]senord|salasana|heslo|has[lł]o|[sş]ifre|` +
    `jelsz[oó]|weryfikac[${L}]*|do[gğ]rulama|` +
    'm[aã] (?:x[aá]c (?:minh|th[uự]c|nh[aậ]n)|k[ií]ch ho[aạ]t|b[aả]o m[aậ]t|đăng nhập|dang nhap)|' +
    CODE_WORD_LATIN +
    `)(?![${L}])|` +
    [
      '(?<![а-яё])код', 'пароль', 'подтвержд', 'підтвердж',
      'رمز', 'كود', 'التحقق', 'تحقق', 'كلمة المرور', 'كلمة السر', 'کد', 'کوڈ', 'تأیید', 'تایید',
      'कोड', 'ओटीपी', 'सत्यापन', 'কোড', 'ওটিপি', 'যাচাই',
      '验证码', '驗證碼', '校验码', '校驗碼', '动态码', '動態碼', '验证', '驗證', '密码', '密碼', '激活码', '啟用碼',
      '确认码', '確認碼', '登录码', '登入碼', '登錄碼', '安全码', '安全碼', '授权码', '授權碼', '口令',
      '認証', '確認', '(?<!クーポン|プロモーション|プロモ|紹介|招待|割引)コード', 'パスワード', '暗証番号',
      '인증', '(?<!쿠폰 ?|할인 ?|추천 ?|프로모션 ?)코드', '비밀번호',
      'รหัส(?!ไปรษณีย์|สินค้า|ส่วนลด|โปรโมชั่น|คูปอง)', 'ยืนยัน',
      'קוד(?![\\u05d0-\\u05ea])', 'אימות',
      'κωδικ', 'επαλ[ηή]θευσ',
    ].join('|'),
  'gi',
);

/**
 * KEYWORDS for one look at a word. Not global, so it keeps no lastIndex: a look at one word must
 * not move where the next scan of a whole text starts (matchAll starts at a regex's lastIndex).
 */
const KEYWORD_IN_WORD = new RegExp(KEYWORDS.source, 'i');

/** A code word on its own: "code", not "verification code" or "Anmeldecode". */
const BARE_CODE_WORD = new RegExp(
  `^(?:codes?|c[oó]digos?|codice|codul|k[oó]d[${L}]{0,5}|kood[${L}]{0,4}|код[а-яё]*|كود|कोड|コード|코드|קוד|কোড|کد|کوڈ)$`,
  'i',
);
/** Words that name a code ("PIN", "password", "Anmeldecode"), rather than an action or a process. */
const NOUN_WORD = new RegExp(
  '^(?:otp|pin|mfa|2fa|passcodes?|pass code|passwords?|token|one[- ]?time|clave|contrase[nñ]a|senha|mot de passe|' +
    `passwort|kennwort|wachtwoord|passord|l[oö]senord|salasana|heslo|has[lł]o|[sş]ifre|jelsz[oó])$|(?:code|kod|kood|kód)[${L}]*$|^[^\\u0000-\\u024f]`,
  'i',
);
/**
 * "sign in", "log in", "access": before a number they count only right before it ("Sign in with
 * 482910"), not in "New sign-in from Mountain View, 94043"; after it only as "to sign in".
 */
const ACTION_WORD = /^(?:log[ -]?in|sign[ -]?in|sign[ -]?up|login|signin|access)$/i;
/** "confirmed", "verified", "activated": they describe something done, not a code to type. */
const STATUS_WORD = new RegExp(`^(?:v[eé]rif|confirm|activ|valid|authent)[${L}]*(?:ed|é|ée|és|ées|ad[oa]s?|at[oia]|iert)$`, 'i');

/** "zip code", "promo code"...: the word before a code word says it is another kind of code. */
const OTHER_CODES =
  /(?<![a-z])(?:zip|postal|post|area|country|promo|promotional|discount|coupon|voucher|gift|card|referral|invite|invitation|tracking|swift|sort|bank|product|item|colou?r|source|qr|bar|html|css|status|error|response|reason|dress|region|language|currency|airport|tax|activity|offer|booking|reservation|flight|ticket|order|redeem|reward|campaign|sale|slevov[ýy])[\s-]{0,2}$/i;
/** "code promo", "código postal", "codice sconto"...: the word after it says so. */
const OTHER_CODES_AFTER =
  /^[\s:-]{0,3}(?:(?:de|di|da|do)\s+)?(?:promo|postal|post|r[ée]duc|descuento|desconto|sconto|fiscale|promocional|promozionale|cadeau|parrainage|avantage|rabatowy|promocyjny|pocztowy|скидк|промо|купон|الخصم|ไปรษณีย์)/i;

const NOT_CODE_LIST =
  'order|invoice|receipt|ref|reference|ticket|case|account|acct|customer|member|id|no\\.|nr|number|phone|mobile|' +
  'tel|telephone|fax|call|zip|postal|post|suite|ste|apt|unit|floor|room|amount|total|price|cost|qty|quantity|' +
  'version|ver|build|port|ext|extension|transaction|tracking|booking|reservation|serial|sku|item|product|model|' +
  'year|since|copyright|ein|tax|vat|payment|paid|deposit|appointment|balance|charged?|refund|fee|debited|' +
  'credited|card|ending';

/** Words that say the number after them is something else: an order, an account, an amount... */
const NOT_CODE_WORDS = new RegExp(
  `(?<![${L}0-9])(?:${NOT_CODE_LIST})(?![${L}])|©|(?<!<)#(?!>)|订单|訂單|注文|주문|заказ`,
  'gi',
);
/** A line that is only a label for the value below it: "Customer number:", "Amount". */
const LABEL_LINE_END = new RegExp(`(?:(?<![${L}0-9])(?:${NOT_CODE_LIST})(?![${L}])|©|#)\\s*[:#.]?\\s*$`, 'i');
/** "number", "ID", "No.": right after a code word they are part of its name ("PIN number", "code ID"). */
const IDENTIFIER_WORD = /^(?:number|no\.|nr|id|#)$/i;
/** Words that may stand between a label and its number: "account ending in 4321", "deposit of 1500", "ID is 4821". */
const LABEL_LINK_WORDS = new Set(['is', 'was', 'are', 'of', 'in', 'at', 'on', 'the', 'a', 'an']);
const NOT_LETTERS = new RegExp(`[^${L}]+`, 'i');
/** "verify your account: 4821": the word after the verb names what the code is for. */
const VERB_OBJECT =
  /(?:v[eé]rif\w*|confirm\w*|activat\w*|sign[ -]?in|log[ -]?in|login|access|secure|protect|unlock)\s+(?:(?:in)?to\s+)?(?:your|my|the|this|an?)\s+$/i;
/** "482910 is your ...": the number is what the sentence goes on to name. */
const CONNECTOR =
  /^[\s:,-]*(?:is|was|as|est|es|é|ist)\s+(?:your|the|a|an|this|votre|ton|tu|su|seu|sua|o|dein|ihr|il|la|el)\s/i;
/** "Enter 482910", "Type: AB12CD". */
const INSTRUCTION = /(?<![a-z])(?:enter|type|input|key in)\s*:?\s*$/i;
/**
 * A number followed by a time unit or a count is a duration or a quantity, not a code:
 * "1440 minutes", "15 min", "1500 points", "1500 stores".
 */
const QUANTITY =
  /^\s?(?:(?:sec(?:ond)?s?|min(?:ute)?s?|hours?|hrs?|days?|weeks?|months?|years?|ms|[smh]|minuten|minutos|minuti|minuter|minutter|minuuttia|stunden?|heures?|horas?|dakika|saat|menit|jam|points?|pts|miles|credits?|coins?|stars?|reviews?|followers?|likes|views|users?|people|members|customers|items|products|orders|downloads?|stores?|shops?|locations?|countries|cities|km|kg|lbs?|steps)(?![a-z])|phút|giờ|分钟|分|秒|小时|時間|분|초|시간|мин|час|сек|дн|นาที|دقيقة|دقائق|ساعة|मिनट|घंटे)/i;
/** Shop talk near a code makes it a discount code: "for 20% off", "at checkout". */
const PROMO =
  /(?<![a-z])(?:off|checkout|discount|coupon|voucher|promo|sale|free shipping|shop now|redeem|descuento|desconto|r[ée]duction|rabatt|sconto|korting)(?![a-z])|скидк|割引|할인|优惠|クーポン|쿠폰/i;
const CLAUSE_END = /[\n.!?。！？]/;
const LINE_NOISE = /[\s\u0001\p{P}\p{S}\ud800-\udfff]/u;
/** Capital words that are not codes even right after "code:". */
const LETTER_STOPWORDS = new Set(
  (
    'NOTE IMPORTANT FREE NEW HERE BELOW THIS THAT YOUR WITH ONLY NEVER VALID SHARE CODE CODES OTP PIN SMS DEAR ' +
    'HELLO THANKS PLEASE ENTER VERIFY CONFIRM LOGIN SIGN STOP HELP INFO REPLY TEXT EMAIL ACCOUNT EXPIRES MINUTES'
  ).split(' '),
);
/** Groups of a dashed code that are a label in front of the code, not a part of it: "OTP-482910". */
const DASH_LABEL = /^(?:OTP|PIN|CODE|SMS|TAN|MFA|2FA|KEY)$/i;

interface Hit {
  index: number;
  end: number;
  /** A code word on its own ("code", "código"), not one that says which code ("verification code"). */
  bare: boolean;
  /** Names a code: code, OTP, PIN, password... */
  noun: boolean;
  /** "sign in", "log in", "access". */
  action: boolean;
  /** "zip code", "promo code", "code postal": names another kind of code. */
  other: boolean;
  /** Comes right after "to": "Use 4821 to sign in". */
  afterTo: boolean;
}

function keywordHits(text: string): Hit[] {
  const hits: Hit[] = [];
  for (const match of text.matchAll(KEYWORDS)) {
    const word = match[0];
    const index = match.index ?? 0;
    const end = index + word.length;
    if (STATUS_WORD.test(word)) continue;
    if (/^п[оі]дтвер/i.test(word) && /^(?:ён|ен[аоы]?)(?![а-яё])/i.test(text.slice(end, end + 4))) continue;
    const bare = BARE_CODE_WORD.test(word);
    const other =
      bare && (OTHER_CODES.test(text.slice(Math.max(0, index - 30), index)) || OTHER_CODES_AFTER.test(text.slice(end, end + 30)));
    hits.push({
      index,
      end,
      bare,
      noun: bare || NOUN_WORD.test(word),
      action: ACTION_WORD.test(word),
      other,
      afterTo: /(?<![a-z])to\s+$/i.test(text.slice(Math.max(0, index - 5), index)),
    });
  }
  return hits;
}

function spans(pattern: RegExp, text: string): Array<{ index: number; end: number }> {
  const out: Array<{ index: number; end: number }> = [];
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    out.push({ index, end: index + match[0].length });
  }
  return out;
}

/** The last of these (sorted, non-overlapping) spans that ends at or before `pos`, as an index; -1 if none. */
function lastEndingBy(list: ReadonlyArray<{ end: number }>, pos: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((list[mid] as { end: number }).end <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** The first of these spans that starts at or after `pos`, as an index (list.length if none). */
function firstStartingFrom(list: ReadonlyArray<{ index: number }>, pos: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((list[mid] as { index: number }).index < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lengthRange(length: CodeOptions['length'], alphanumeric: boolean): { min: number; max: number } {
  if (typeof length === 'number') return { min: length, max: length };
  const min = length?.min ?? 4;
  const max = length?.max ?? (alphanumeric ? 12 : 8);
  return { min, max };
}

function maskText(text: string): string {
  const chars = text.split('');
  let masked = false;
  const hide = (index: number, length: number): void => {
    for (let i = index; i < index + length; i++) chars[i] = FILLER;
    masked = true;
  };
  for (const mask of MASKS) {
    for (const match of text.matchAll(mask)) hide(match.index ?? 0, match[0].length);
  }
  for (const match of text.matchAll(SIZE_IN_CAPITALS)) {
    const index = match.index ?? 0;
    const end = index + match[0].length;
    if (standsAlone(text, index, end) || CODE_WORD_BEFORE.test(text.slice(Math.max(0, index - 12), index))) continue;
    hide(index, match[0].length);
  }
  return masked ? chars.join('') : text;
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

/**
 * True when the digits at [start, end) are part of a longer number a mask did not
 * catch: 12-34, 10:30, 1/2, 3.5 or 1,250 (but not "582039, 5 minutes").
 */
function joinedToNumber(text: string, start: number, end: number): boolean {
  const before = text[start - 1] ?? '';
  const after = text[end] ?? '';
  if ('/:-'.includes(before) && before !== '' && /\d/.test(text[start - 2] ?? '')) return true;
  if ('/:-'.includes(after) && after !== '' && /\d/.test(text[end + 1] ?? '')) return true;
  if (before === '.' && /\d/.test(text[start - 2] ?? '')) return true;
  if (after === '.' && /\d/.test(text[end + 1] ?? '')) return true;
  // A comma joins numbers only as a thousands separator: exactly three digits after it.
  if (after === ',' && /^\d{3}(?!\d)/.test(text.slice(end + 1, end + 5))) return true;
  if (before === ',' && end - start === 3 && /\d/.test(text[start - 2] ?? '')) return true;
  return false;
}

/**
 * A dashed code with letters ("1234-ABCD", "ABC-123", "AB12-CD34-EF56") is one code
 * when every group has 3 or more characters. A short prefix ("G-482910", "FB-48291"),
 * a label ("OTP-482910") or a word ("482910-valid") is not part of the code.
 */
function isDashedCode(token: string): boolean {
  const groups = token.split('-');
  if (groups.some((group) => group.length < 3 || DASH_LABEL.test(group))) return false;
  return !(groups.some((group) => /^[a-z]+$/.test(group)) && groups.some((group) => /^\d+$/.test(group)));
}

/** A group of letters only, one of them lower case: a word ("valid", "Expires"), not a group of a code in capitals. */
const WORD_GROUP = /^[A-Za-z]*[a-z][A-Za-z]*$/;

/**
 * A dashed token without the label or short prefix in front of its code ("OTP-K7QX9P",
 * "FB-K7QX9P"), the label after it ("K7QX9P-OTP"), and a word glued to a code in capitals
 * ("K7QX9P-valid", "Expires-K7QX9P"): the code, and where it starts in the token. A word stays
 * with groups in lower case, as in "x7k2-pqmn", where it can't be told from the code.
 */
function withoutLabels(token: string): { code: string; at: number } {
  const groups = token.split('-');
  let first = 0;
  let last = groups.length - 1;
  while (first < last && ((groups[first] as string).length < 3 || DASH_LABEL.test(groups[first] as string))) first++;
  while (last > first && DASH_LABEL.test(groups[last] as string)) last--;
  const inCapitals = (from: number, to: number): boolean => groups.slice(from, to + 1).every((group) => !/[a-z]/.test(group));
  while (last > first && WORD_GROUP.test(groups[last] as string) && inCapitals(first, last - 1)) last--;
  while (first < last && WORD_GROUP.test(groups[first] as string) && inCapitals(first + 1, last)) first++;
  let at = 0;
  for (let i = 0; i < first; i++) at += (groups[i] as string).length + 1;
  return { code: groups.slice(first, last + 1).join('-'), at };
}

/** A word of capital letters that could be a letters-only code: not a keyword, not in a text all in capitals. */
function isLetterCode(text: string, code: string, start: number, end: number): boolean {
  if (code.split('-').some((group) => LETTER_STOPWORDS.has(group))) return false;
  const keyword = KEYWORD_IN_WORD.exec(code);
  if (keyword && keyword[0].length === code.length) return false;
  // In a text written all in capitals, a word in capitals can't be told from a code.
  return /[a-z]/.test(text.slice(Math.max(0, start - 40), start)) || /[a-z]/.test(text.slice(end, end + 40));
}

const GROUPED = /(?<![A-Za-z0-9_\u0001])\d{2,4}(?:[ -]\d{2,4}){1,3}(?![A-Za-z0-9_\u0001])/g;
const SPACED = /(?<![A-Za-z0-9_\u0001])\d(?: \d){3,7}(?![A-Za-z0-9_\u0001])/g;
/** One digit per line, as one-digit boxes laid out as blocks become: "4\n8\n2\n9\n1\n0". */
const BOXES = /(?<=^|\n)\d(?:\n\n?\d){3,7}(?=\n|$)/g;
const DIGIT_RUN = /\d+/g;
/** The longest group of a code with letters that is looked for, however long a code is asked for. */
const MAX_LETTER_GROUP = 64;

interface LetterShapes {
  /** Capital letters and digits: "K7QX9P", "AB12-CD34". */
  capitals: RegExp;
  /** Letters of either case and digits: "k7qx9p". */
  any: RegExp;
  /** Capital letters only: "KQXMPT". */
  letters: RegExp;
}

const letterShapes = new Map<number, LetterShapes>();

/**
 * The shapes of codes with letters, each group (between dashes) at most `group` characters: 12 by
 * default, more when a longer code is asked for. One group per try keeps each scan linear.
 *
 * A code is read whole, up to 8 groups: a match never starts right after a group that could be
 * part of it and a dash, nor ends right before a dash and such a group. So
 * "4F2A-9BC1-77DE-0A1B-C3D4" is one code (too long, unless that length is asked for), never
 * "C3D4"; "G-K7QX9P" still gives "K7QX9P", since one letter is no group of a code.
 */
function shapesFor(group: number): LetterShapes {
  let shapes = letterShapes.get(group);
  if (!shapes) {
    const shape = (chars: string, least: number): RegExp => {
      const part = `[${chars}]{${least},${group}}`;
      return new RegExp(
        `(?<![A-Za-z0-9_\\u0001]|(?<![A-Za-z0-9_\\u0001])${part}-)${part}(?:-${part}){0,7}` +
          `(?![A-Za-z0-9_\\u0001]|-${part}(?![A-Za-z0-9_\\u0001]))`,
        'g',
      );
    };
    shapes = { capitals: shape('A-Z0-9', 2), any: shape('A-Za-z0-9', 2), letters: shape('A-Z', 3) };
    letterShapes.set(group, shapes);
  }
  return shapes;
}

function collectCandidates(text: string, source: number, alphanumeric: boolean, longest: number): Candidate[] {
  const shapes = shapesFor(Math.min(MAX_LETTER_GROUP, Math.max(12, longest)));
  const out: Candidate[] = [];
  // Which characters already belong to a candidate: each pass only adds what doesn't overlap.
  const taken = new Uint8Array(text.length);
  const push = (code: string, start: number, end: number, kind: CandidateKind): void => {
    for (let i = start; i < end; i++) if (taken[i]) return;
    taken.fill(1, start, end);
    out.push({ code, start, end, kind, score: 0, source, near: false });
  };

  // Letters and digits together: "K7QX9P", "AB12-CD34". A dashed code goes first, so its
  // digit groups don't come back on their own ("1234-ABCD" is not "1234").
  // A label or a short prefix before it ("OTP-K7QX9P", "FB-K7QX9P") is no part of the code.
  const later: Array<{ code: string; start: number }> = [];
  for (const match of text.matchAll(alphanumeric ? shapes.any : shapes.capitals)) {
    const { code, at } = withoutLabels(match[0]);
    if (!/\d/.test(code) || !/[A-Za-z]/.test(code)) continue;
    const start = (match.index ?? 0) + at;
    if (code.includes('-') && isDashedCode(code)) push(code, start, start + code.length, 'mixed');
    else later.push({ code, start });
  }
  // Codes split into groups: "123 456", "123-456", "12 34 56", "1234 5678".
  for (const match of text.matchAll(GROUPED)) {
    const separators = match[0].replace(/\d/g, '');
    if (new Set(separators).size !== 1) continue;
    const digits = match[0].replace(/\D/g, '');
    if (digits.length < 6 || digits.length > 8) continue;
    const start = match.index ?? 0;
    push(digits, start, start + match[0].length, 'grouped');
  }
  // One digit per box: "4 8 2 9 1 0", or one per line.
  for (const match of text.matchAll(SPACED)) {
    const start = match.index ?? 0;
    push(match[0].replace(/ /g, ''), start, start + match[0].length, 'spaced');
  }
  for (const match of text.matchAll(BOXES)) {
    const start = match.index ?? 0;
    push(match[0].replace(/\n/g, ''), start, start + match[0].length, 'boxes');
  }
  // Plain digit runs. A run that touches ASCII letters ("A12345", "12345px") is not a numeric code.
  for (const match of text.matchAll(DIGIT_RUN)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (isAsciiWordChar(text[start - 1]) || isAsciiWordChar(text[end])) continue;
    if (joinedToNumber(text, start, end)) continue;
    push(match[0], start, end, 'digits');
  }
  for (const { code, start } of later) push(code, start, start + code.length, 'mixed');
  // Capital letters only, "KQXMPT": only when the caller expects letters ("OTP-KQXMPT" too).
  if (alphanumeric) {
    for (const match of text.matchAll(shapes.letters)) {
      const { code, at } = withoutLabels(match[0]);
      const start = (match.index ?? 0) + at;
      const end = start + code.length;
      if (isLetterCode(text, code, start, end)) push(code, start, end, 'letters');
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

interface AfterKeyword {
  hit: Hit;
  distance: number;
  /** Joined to the number: "482910 is your OTP", "Use 4821 to sign in". */
  linked: boolean;
  /** No line or sentence end between the number and the word. */
  sameClause: boolean;
}

/** The first code word after a number, within its window, that can describe it. */
function keywordAfter(text: string, hits: readonly Hit[], end: number, limit: number): AfterKeyword | undefined {
  for (let k = firstStartingFrom(hits, end); k < hits.length; k++) {
    const hit = hits[k] as Hit;
    if (hit.end > limit) break;
    if (hit.other) return undefined;
    if (hit.action && !hit.afterTo) continue;
    const between = text.slice(end, hit.index);
    return { hit, distance: hit.index - end, linked: hit.afterTo || CONNECTOR.test(between), sameClause: !CLAUSE_END.test(between) };
  }
  return undefined;
}

/**
 * How strongly a word right before the number says it is something else: "Order 55102938",
 * "Account number: 99812734", "Card ending 1234" give 4. A label with other words between
 * it and the number ("login to account sam: FKGHC", where "account" names "sam") gives
 * only 2. The label must sit within 30 characters, with no other number in between, and
 * no code word closer to the number; 0 means no label.
 */
function labelWeight(
  text: string,
  hits: readonly Hit[],
  bads: ReadonlyArray<{ index: number; end: number }>,
  start: number,
  after: AfterKeyword | undefined,
): number {
  let from = start;
  for (let i = start - 1; i >= 0 && start - i <= 30; i--) {
    const ch = text.charCodeAt(i);
    if ((ch >= 48 && ch <= 57) || ch === 1) break;
    from = i;
  }
  const b = lastEndingBy(bads, start);
  const bad = b >= 0 ? bads[b] : undefined;
  if (!bad || bad.index < from) return 0;
  const k = lastEndingBy(hits, start);
  const hit = k >= 0 ? hits[k] : undefined;
  if (hit && !hit.other && hit.end > bad.end) return 0;
  // "Enter this code to verify your account: 4821".
  if (VERB_OBJECT.test(text.slice(Math.max(0, bad.index - 40), bad.index))) return 0;
  // "Your PIN number is 4821", "CODE ID 48291".
  if (IDENTIFIER_WORD.test(text.slice(bad.index, bad.end))) {
    const j = lastEndingBy(hits, bad.index);
    const before = j >= 0 ? hits[j] : undefined;
    if (before && before.noun && !before.other && bad.index - before.end <= 3) return 0;
  }
  // "Dear Customer, 482910 is your OTP".
  if (after && after.linked && after.sameClause) return 0;
  const words = text.slice(bad.end, start).split(NOT_LETTERS).filter(Boolean);
  return words.every((word) => LABEL_LINK_WORDS.has(word.toLowerCase())) ? 4 : 2;
}

/**
 * The code word closest before a number, from the hit at `k` back to `from`. An action
 * word (sign in, log in) counts only within 20 characters. A word that names another
 * kind of code ("promo code") blocks the words before it.
 */
function closestKeyword(hits: readonly Hit[], k: number, start: number, from: number): { keyword?: Hit; at: number; blocked: boolean } {
  for (let j = k; j >= 0; j--) {
    const hit = hits[j] as Hit;
    if (hit.index < from) break;
    if (hit.other) return { at: j, blocked: true };
    if (hit.action && start - hit.end > 20) continue;
    return { keyword: hit, at: j, blocked: false };
  }
  return { at: k, blocked: false };
}

/** Where the sentence around `start` begins, but not before `floor`. */
function sentenceStart(text: string, start: number, floor: number): number {
  for (let i = start - 1; i > floor; i--) {
    const ch = text[i];
    if (ch === '\n' || ch === '。' || ch === '！' || ch === '？') return i + 1;
    if ((ch === '.' || ch === '!' || ch === '?') && /\s/.test(text[i + 1] ?? '')) return i + 1;
  }
  return floor;
}

/** True when the number's line holds nothing else but punctuation. Reads at most 200 characters each way. */
function standsAlone(text: string, start: number, end: number): boolean {
  for (let i = start - 1, steps = 0; i >= 0; i--, steps++) {
    const ch = text[i] as string;
    if (ch === '\n') break;
    if (steps >= 200 || !LINE_NOISE.test(ch)) return false;
  }
  for (let i = end, steps = 0; i < text.length; i++, steps++) {
    const ch = text[i] as string;
    if (ch === '\n') break;
    if (steps >= 200 || !LINE_NOISE.test(ch)) return false;
  }
  return true;
}

/** True when the line before the number's line is a label such as "Customer number:" or "Amount". */
function labelLineBefore(text: string, start: number): boolean {
  let i = start - 1;
  while (i >= 0 && text[i] !== '\n' && start - i < 200) i--;
  if (i < 0 || text[i] !== '\n') return false;
  while (i >= 0 && /\s/.test(text[i] as string) && start - i < 400) i--;
  if (i < 0) return false;
  const piece = text.slice(Math.max(0, i - 59), i + 1);
  const lineStart = piece.lastIndexOf('\n');
  return LABEL_LINE_END.test(lineStart === -1 ? piece : piece.slice(lineStart + 1));
}

/** True when shop talk ("for 20% off", "at checkout") is in the same clause as the number. */
function promoNear(text: string, start: number, end: number): boolean {
  const after = text.slice(end, end + 40);
  const cut = after.search(CLAUSE_END);
  if (PROMO.test(cut === -1 ? after : after.slice(0, cut))) return true;
  let before = text.slice(Math.max(0, start - 40), start);
  for (let i = before.length - 1; i >= 0; i--) {
    if (CLAUSE_END.test(before[i] as string)) {
      before = before.slice(i + 1);
      break;
    }
  }
  return PROMO.test(before);
}

interface ScoreContext {
  min: number;
  max: number;
  alphanumeric: boolean;
  explicitLength: boolean;
  subject: boolean;
}

/** Scores every candidate of one source by the words around it, its length and its layout. */
function scoreCandidates(text: string, found: Candidate[], context: ScoreContext): void {
  const count = found.length;
  if (count === 0) return;
  const hits = keywordHits(text);
  const bads = spans(NOT_CODE_WORDS, text);
  const lengths = found.map((c) => c.code.replace(/-/g, '').length);
  const quantities = found.map((c) => QUANTITY.test(text.slice(c.end, c.end + 12)));
  // A number that could itself be the code: of the requested length, and not "10 minutes" or "1500 points".
  const plausible = found.map((_, i) => (lengths[i] as number) >= context.min && (lengths[i] as number) <= context.max && !quantities[i]);

  const after: Array<AfterKeyword | undefined> = new Array(count);
  for (let i = count - 1, next = text.length; i >= 0; i--) {
    const c = found[i] as Candidate;
    after[i] = keywordAfter(text, hits, c.end, Math.min(c.end + 40, next));
    if (plausible[i]) next = c.start;
  }
  const labels = found.map((c, i) => labelWeight(text, hits, bads, c.start, after[i]));
  // A code word right before the next candidate names that one: in "Welcome to ACME. Use code
  // SAVE20", "code" is SAVE20's, so it backs nothing before it, unless it is joined to that
  // ("482910 is your code"). Candidates are in order, and the word is within 40 characters.
  const ownsNext = (i: number): boolean => {
    const a = after[i];
    if (a === undefined || a.linked) return false;
    let j = i + 1;
    while (j < count && (found[j] as Candidate).start < a.hit.end) j++;
    const next = found[j];
    return next !== undefined && /^[\s:#-]{0,3}$/.test(text.slice(a.hit.end, next.start));
  };
  const labeled = labels.map((weight) => weight > 0);
  // Only a number that could be the code, and isn't labeled as something else, ends the
  // window of words read before the next one: "Your code (valid for 10 minutes) is 482910".
  const prevBlockerEnd: number[] = new Array(count);
  for (let i = 0, last = 0; i < count; i++) {
    const c = found[i] as Candidate;
    prevBlockerEnd[i] = last;
    if (plausible[i] && !labeled[i] && c.kind !== 'letters') last = c.end;
  }

  found.forEach((c, i) => {
    const floor = prevBlockerEnd[i] as number;
    const windowStart = Math.max(floor, c.start - 80);
    let k = lastEndingBy(hits, c.start);
    let keyword: Hit | undefined;
    let extended = false;
    let closest = closestKeyword(hits, k, c.start, windowStart);
    if (closest.keyword) {
      keyword = closest.keyword;
      k = closest.at;
    } else if (!closest.blocked) {
      // A labeled number sits between ("Card ending 1234 is 482910"): read back to the start of the sentence.
      let skipped = false;
      for (let j = i - 1; j >= 0 && (found[j] as Candidate).start >= windowStart; j--) if (plausible[j] && labeled[j]) skipped = true;
      if (skipped) {
        closest = closestKeyword(hits, k, c.start, sentenceStart(text, c.start, Math.max(floor, c.start - 200)));
        keyword = closest.keyword;
        extended = keyword !== undefined;
      }
    }
    // The closest word that says which code it is ("verification", "OTP"), not just "code".
    let qualified: Hit | undefined;
    if (keyword && !extended) {
      for (let j = k; j >= 0 && (hits[j] as Hit).index >= windowStart; j--) {
        const hit = hits[j] as Hit;
        if (hit.other) break;
        if (!hit.bare && !(hit.action && c.start - hit.end > 20)) {
          qualified = hit;
          break;
        }
      }
    }
    const distance = keyword && !extended ? c.start - keyword.end : Number.POSITIVE_INFINITY;
    const qualifiedDistance = qualified ? c.start - qualified.end : Number.POSITIVE_INFINITY;
    const a = ownsNext(i) ? undefined : after[i];
    const afterClose = a !== undefined && (a.distance <= 20 || a.linked);
    const instructed = INSTRUCTION.test(text.slice(Math.max(0, c.start - 12), c.start));
    const length = lengths[i] as number;

    let score = 0;
    if (keyword) score += extended ? 3 : distance <= 20 ? 6 : distance <= 50 ? 4 : 2;
    if (a) score += afterClose ? 3 : 1;
    if (instructed) score += 3;
    score -= labels[i] as number;
    score += length === 6 ? 3 : length >= 4 && length <= 8 ? 1.5 : 0;
    if (c.kind === 'digits' && length === 4) {
      const year = Number(c.code);
      // A year, unless the code word is right there: "Your Uber code: 2024", "2024 is your code".
      const named = (keyword?.noun === true && distance <= 20) || (a !== undefined && a.linked);
      if (year >= 1900 && year <= 2099 && !named && !context.explicitLength) score -= 5;
    }
    if (quantities[i]) score -= 5;
    if (c.kind === 'spaced' || c.kind === 'boxes') score -= 1;
    if (c.kind === 'boxes' && distance > 60) score -= 100;
    const alone = standsAlone(text, c.start, c.end) && !labelLineBefore(text, c.start);
    if (c.kind === 'mixed') {
      if (context.alphanumeric) {
        // Any word with letters and digits ("iOS17", "sam1990") is no code without a code word.
        const backed = distance <= 40 || afterClose || instructed || (alone && !/[a-z]/.test(c.code));
        if (!backed) score -= 100;
      } else {
        // Without { alphanumeric }, letters need a word that says which code: "Use code SAVE20" is a coupon.
        const backed = qualifiedDistance <= 25 || (afterClose && a !== undefined && !a.hit.bare);
        score -= backed ? 1 : 100;
      }
    }
    if (c.kind === 'letters' && !(distance <= 20 || instructed || afterClose || (alone && distance <= 60))) score -= 100;
    if (promoNear(text, c.start, c.end) && !(qualifiedDistance <= 20 || (afterClose && a !== undefined && !a.hit.bare))) {
      score -= 6;
    }
    if (alone) score += 3;
    if (context.subject) score += 1.5;
    c.score = score;
    c.near = distance <= 40 || (a !== undefined && a.distance <= 20) || instructed;
  });
}

function matchCode(re: RegExp, text: string): string | null {
  const match = re.exec(text);
  if (!match) return null;
  const code = match.groups?.code ?? match[1] ?? match[0];
  return code ? code.trim() || null : null;
}

function findByPattern(sources: readonly CodeSource[], pattern: RegExp): string | null {
  const re = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
  for (const source of sources) {
    const code = matchCode(re, source.text) ?? matchCode(re, normalizeForCodes(source.text));
    if (code) return code;
  }
  return null;
}

/**
 * Finds the one-time code (OTP) in an email or text message, or null.
 *
 * It looks for 4 to 8 digit numbers (also "123 456" and "123-456", returned as
 * "123456"), scores each by the words around it (code, verification, OTP, PIN,
 * sign in ... in about 30 languages), its length and whether it stands on its own
 * line, and skips numbers that are dates, times, prices, phone numbers, years,
 * addresses, links, durations, or order, account and customer numbers.
 *
 * Pass the text (an HTML string is read as the words a person sees), an email's
 * parts as `{ subject, html, text }` (read like an email: its text, then the words
 * of its HTML, then its subject), or your own list of `{ text, kind }` sources. It reads
 * the first 1,000,000 characters of HTML, and the first 200,000 characters of each text and of
 * the words in the HTML.
 */
export function findCode(
  input: string | { subject?: string | null; html?: string | null; text?: string | null } | readonly CodeSource[],
  options: CodeOptions = {},
): string | null {
  options = optionsOf(options, 'findCode()', '{ length: 6 }');
  checkCodeOptions(options);
  const raw: CodeSource[] = codeSourcesOf(input).map((source) => ({
    kind: source.kind ?? 'body',
    text: (source.text ?? '').slice(0, MAX_SCAN_CHARS),
  }));
  if (options.pattern) return findByPattern(raw, options.pattern);

  const alphanumeric = options.alphanumeric === true;
  const { min, max } = lengthRange(options.length, alphanumeric);
  const explicitLength = options.length !== undefined;
  const all: Candidate[] = [];
  raw.forEach((source, index) => {
    if (!source.text) return;
    const masked = maskText(normalizeForCodes(source.text));
    const found = collectCandidates(masked, index, alphanumeric, max);
    scoreCandidates(masked, found, { min, max, alphanumeric, explicitLength, subject: source.kind === 'subject' });
    all.push(...found);
  });

  const best = new Map<string, Candidate & { seen: number }>();
  for (const candidate of all) {
    const length = candidate.code.replace(/-/g, '').length;
    if (length < min || length > max) continue;
    const key = candidate.code.toUpperCase();
    const existing = best.get(key);
    if (!existing) best.set(key, { ...candidate, seen: 1 });
    else {
      existing.seen++;
      if (candidate.score > existing.score) Object.assign(existing, candidate, { seen: existing.seen });
    }
  }
  let winner: (Candidate & { seen: number }) | undefined;
  for (const candidate of best.values()) {
    const score = candidate.score + (candidate.seen > 1 ? 1 : 0);
    const winnerScore = winner ? winner.score + (winner.seen > 1 ? 1 : 0) : Number.NEGATIVE_INFINITY;
    if (
      score > winnerScore ||
      (winner && score === winnerScore && (candidate.source < winner.source || (candidate.source === winner.source && candidate.start < winner.start)))
    ) {
      winner = candidate;
    }
  }
  if (!winner) return null;
  const finalScore = winner.score + (winner.seen > 1 ? 1 : 0);
  // An explicit length lowers the bar, but only for a number next to a code word.
  return finalScore >= (explicitLength && winner.near ? 1 : 4) ? winner.code : null;
}
