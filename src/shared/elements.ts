// An element of a markup text as it is written: <tag attrs>body</tag>.
export interface FoundElement {
  start: number;
  end: number;
  attrs: string;
  body: string;
}

// Finds the elements with this tag in HTML or XML, each up to the first closing tag after it.
// The text is read once from front to back. A pattern like /<tag[^>]*>[\s\S]*?<\/tag>/ takes
// the square of the length on opening tags that are never closed, and the text may come from
// a server nobody knows.
export function findElements(text: string, tag: string, limit = Infinity): FoundElement[] {
  const open = new RegExp(`<${tag}\\b`, 'gi');
  const close = new RegExp(`</${tag}>`, 'gi');
  const found: FoundElement[] = [];
  while (found.length < limit) {
    const start = open.exec(text);
    if (!start) break;
    const tagEnd = text.indexOf('>', open.lastIndex);
    if (tagEnd === -1) break;
    close.lastIndex = tagEnd + 1;
    const end = close.exec(text);
    if (!end) break;
    found.push({
      start: start.index,
      end: close.lastIndex,
      attrs: text.slice(open.lastIndex, tagEnd),
      body: text.slice(tagEnd + 1, end.index),
    });
    open.lastIndex = close.lastIndex;
  }
  return found;
}

// The text without the elements with this tag.
export function withoutElements(text: string, tag: string): string {
  let kept = '';
  let at = 0;
  for (const element of findElements(text, tag)) {
    kept += text.slice(at, element.start);
    at = element.end;
  }
  return kept + text.slice(at);
}
