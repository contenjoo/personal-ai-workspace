"use strict";

// Render only the Markdown structures supported in chat. Raw HTML and remote embeds
// never enter the page. All plain text, including fenced code, stays in text nodes.
const workspaceMarkdown = (() => {
  const parser = window.markdownit({html:false, linkify:true, maxNesting:36});
  const containers = new Set(["p","strong","em","s","ul","ol","li","blockquote",
    "h1","h2","h3","h4","h5","h6","thead","tbody","tr","th","td"]);

  function externalLink(value) {
    try {
      const url = new URL(value);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
      const link = document.createElement("a");
      link.href = url.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      return link;
    } catch {return null;}
  }

  function appendTokens(root,tokens) {
    const parents = [root];
    for (const token of tokens) {
      const parent = parents[parents.length-1];
      if (token.nesting === -1) {
        parents.pop();
        continue;
      }
      if (token.nesting === 1) {
        let element;
        if (token.type === "link_open") {
          element = externalLink(token.attrGet("href")) || document.createElement("span");
        } else if (token.type === "table_open") {
          const frame = document.createElement("div");
          frame.className = "markdown-table-scroll";
          frame.tabIndex = 0;
          frame.setAttribute("role","region");
          frame.setAttribute("aria-label","답변 표");
          element = document.createElement("table");
          frame.append(element);
          parent.append(frame);
          parents.push(element);
          continue;
        } else if (containers.has(token.tag) && !token.hidden) {
          element = document.createElement(token.tag);
          if (token.tag === "ol" && token.attrGet("start")) element.start = Number(token.attrGet("start"));
          if (token.tag === "th") element.scope = "col";
          if (token.tag === "th" || token.tag === "td") {
            const align = /^text-align:(left|right|center)$/.exec(token.attrGet("style") || "");
            if (align) element.classList.add("markdown-align-"+align[1]);
          }
        }
        if (element) parent.append(element);
        parents.push(element || parent);
        continue;
      }

      switch (token.type) {
        case "inline": appendTokens(parent,token.children || []); break;
        case "text":
        case "html_inline":
        case "html_block": parent.append(token.content); break;
        case "softbreak":
        case "hardbreak": parent.append(document.createElement("br")); break;
        case "hr": parent.append(document.createElement("hr")); break;
        case "code_inline":
        case "code_block":
        case "fence": {
          const code = document.createElement("code");
          code.textContent = token.content;
          if (token.type === "code_inline") parent.append(code);
          else {
            const pre = document.createElement("pre");
            pre.append(code);
            parent.append(pre);
          }
          break;
        }
        case "image": {
          const link = externalLink(token.attrGet("src"));
          const label = token.content || "이미지 보기";
          if (link) {link.textContent = label; parent.append(link);}
          else parent.append(label);
          break;
        }
      }
    }
  }
  function render(value,inline=false) {
    const container = document.createElement(inline ? "span" : "div");
    if (!inline) container.className = "workspace-markdown";
    const source = String(value ?? "");
    appendTokens(container,inline ? parser.parseInline(source,{}) : parser.parse(source,{}));
    return container;
  }
  return {render};
})();
