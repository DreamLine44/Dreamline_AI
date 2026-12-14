function renderInlineMarkdown(container, text) {
  const expression = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|_([^_\n]+)_|\[([^\]]+)\]\((https:\/\/[^)\s]+)\)|https:\/\/[^\s<>"'`]+/g;
  let cursor = 0;
  for (const match of text.matchAll(expression)) {
    const start = match.index;
    const end = start + match[0].length;
    container.append(document.createTextNode(text.slice(cursor, start)));

    if (match[1] !== undefined) {
      const code = document.createElement("code");
      code.textContent = match[1];
      container.append(code);
    } else if (match[2] !== undefined || match[3] !== undefined) {
      const strong = document.createElement("strong");
      strong.textContent = match[2] ?? match[3];
      container.append(strong);
    } else if (match[4] !== undefined || match[5] !== undefined) {
      const emphasis = document.createElement("em");
      emphasis.textContent = match[4] ?? match[5];
      container.append(emphasis);
    } else {
      const label = match[6];
      let rawUrl = label === undefined ? match[0] : match[7];
      while (/[.,!?;:)]+$/.test(rawUrl)) rawUrl = rawUrl.slice(0, -1);
      let url;
      try {
        url = new URL(rawUrl);
      } catch {
        container.append(document.createTextNode(match[0]));
        cursor = end;
        continue;
      }
      if (url.protocol !== "https:") {
        container.append(document.createTextNode(match[0]));
        cursor = end;
        continue;
      }
      const link = document.createElement("a");
      link.href = url.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer nofollow";
      link.textContent = label ?? rawUrl;
      const suffix = label === undefined
        ? match[0].slice(rawUrl.length)
        : match[7].slice(rawUrl.length);
      container.append(link, document.createTextNode(suffix));
    }
    cursor = end;
  }
  container.append(document.createTextNode(text.slice(cursor)));
}

function isMarkdownBlockStart(line) {
  return /^\s*```/.test(line) ||
    /^ {0,3}#{1,6}\s+/.test(line) ||
    /^\s*(?:[-+*]|\d+[.)])\s+/.test(line) ||
    /^\s{0,3}>\s?/.test(line);
}

function renderMarkdownList(container, lines, startIndex) {
  const first = /^([ \t]*)(?:([-+*])|(\d+[.)]))\s+(.+)$/.exec(lines[startIndex]);
  const rootTag = first[3] ? "ol" : "ul";
  const root = document.createElement(rootTag);
  if (first[3]) {
    const start = Number.parseInt(first[3], 10);
    if (start > 1) root.start = start;
  }
  container.append(root);
  const rootIndent = first[1].replace(/\t/g, "  ").length;
  const stack = [{ indent: rootIndent, list: root, lastItem: null }];
  let index = startIndex;

  while (index < lines.length) {
    const match = /^([ \t]*)(?:([-+*])|(\d+[.)]))\s+(.+)$/.exec(lines[index]);
    if (!match) break;
    const indent = match[1].replace(/\t/g, "  ").length;
    const tag = match[3] ? "ol" : "ul";
    while (stack.length > 1 && indent < stack[stack.length - 1].indent) stack.pop();
    let level = stack[stack.length - 1];
    if (indent > level.indent && level.lastItem) {
      let nested = level.lastItem.lastElementChild;
      if (!nested || !["ol", "ul"].includes(nested.tagName.toLowerCase())) {
        nested = document.createElement(tag);
        level.lastItem.append(nested);
      } else if (nested.tagName.toLowerCase() !== tag) {
        nested = document.createElement(tag);
        level.lastItem.append(nested);
      }
      level = { indent, list: nested, lastItem: null };
      stack.push(level);
    }
    if (tag !== level.list.tagName.toLowerCase()) break;
    const item = document.createElement("li");
    renderInlineMarkdown(item, match[4]);
    level.list.append(item);
    level.lastItem = item;
    index++;
  }
  return index;
}

export function renderAssistantMarkdown(container, text) {
  container.replaceChildren();
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  let index = 0;
  while (index < lines.length) {
    if (!lines[index].trim()) {
      index++;
      continue;
    }

    const fence = /^\s*```([\w+-]*)\s*$/.exec(lines[index]);
    if (fence) {
      const codeLines = [];
      index++;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) codeLines.push(lines[index++]);
      if (index < lines.length) index++;
      const block = document.createElement("div");
      block.className = "assistant-code";
      if (fence[1]) {
        const label = document.createElement("div");
        label.className = "assistant-code-label";
        label.textContent = fence[1];
        block.append(label);
      }
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = codeLines.join("\n");
      pre.append(code);
      block.append(pre);
      container.append(block);
      continue;
    }

    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[index]);
    if (heading) {
      const element = document.createElement(`h${heading[1].length}`);
      renderInlineMarkdown(element, heading[2]);
      container.append(element);
      index++;
      continue;
    }

    if (/^\s*(?:[-+*]|\d+[.)])\s+/.test(lines[index])) {
      index = renderMarkdownList(container, lines, index);
      continue;
    }

    if (/^\s{0,3}>\s?/.test(lines[index])) {
      const quote = document.createElement("blockquote");
      const quoteLines = [];
      while (index < lines.length && /^\s{0,3}>\s?/.test(lines[index])) {
        quoteLines.push(lines[index++].replace(/^\s{0,3}>\s?/, ""));
      }
      renderInlineMarkdown(quote, quoteLines.join(" "));
      container.append(quote);
      continue;
    }

    const paragraph = [];
    while (index < lines.length && lines[index].trim() && !isMarkdownBlockStart(lines[index])) {
      paragraph.push(lines[index++]);
    }
    if (!paragraph.length) paragraph.push(lines[index++]);
    const element = document.createElement("p");
    renderInlineMarkdown(element, paragraph.join(" "));
    container.append(element);
  }
}
