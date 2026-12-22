// RFC 5322 sections 3.2 and 4.4. Recover individual addr-specs without
// depending on the surrounding address list being well formed.
function commentEnds(field: string) {
  // While a comment is open its entry points back to its parent. Matched
  // entries point forward, so even a run of unmatched '(' takes one pass.
  const ends = new Int32Array(field.length);
  let parent = -1;
  for (let i = 0; i < field.length; i++) {
    if (field[i] === "\\") {
      i++;
    } else if (field[i] === "(") {
      ends[i] = parent;
      parent = i;
    } else if (field[i] === ")" && parent >= 0) {
      const start = parent;
      parent = ends[start] ?? -1;
      ends[start] = i;
    }
  }
  return ends;
}

function* tokens(field: string) {
  const atom = /[^\p{Cc}\s()<>[\]:;@\\,."]+/uy;
  const comments = field.includes("(") ? commentEnds(field) : null;
  const missing = new Set<string>();
  let i = 0;
  while (i < field.length) {
    const start = i;
    const c = field.charAt(i++);
    if (c === " " || c === "\t") {
      continue;
    }
    const end = comments?.[start] ?? -1;
    if (c === "(" && end > start) {
      i = end + 1;
      continue;
    }
    if ((c === '"' || c === "[") && !missing.has(c)) {
      const close = c === '"' ? '"' : "]";
      let j = i;
      while (j < field.length && field[j] !== close) {
        j += field[j] === "\\" ? 2 : 1;
      }
      if (j < field.length) {
        i = j + 1;
        yield field.slice(start, i);
        continue;
      }
      // No unescaped closer remains. Resume immediately after the opener.
      missing.add(c);
    }
    atom.lastIndex = start;
    const match = atom.exec(field);
    if (match) {
      i = atom.lastIndex;
      yield match[0];
    } else {
      yield c === "." || c === "@" ? c : "";
    }
  }
  yield "";
}

function* addresses(field: string) {
  let local = "";
  let words: Array<string> = [];
  let dot = false;
  for (const token of tokens(field)) {
    if (words.length && !dot) {
      if (token === ".") {
        dot = true;
        continue;
      }
      if (token === "@" && !local) {
        local = words.join(".");
        words = [];
        continue;
      }
      if (local) {
        yield local + "@" + words.join(".");
      }
      local = "";
      words = [];
    }
    if (token.startsWith("[") && local && !words.length) {
      yield local + "@" + token;
    }
    if (token.startsWith('"') && !local) {
      words.push(token.slice(1, -1).replaceAll(/\\(.)/g, "$1"));
    } else if (token && !'".@['.includes(token.charAt(0))) {
      words.push(token);
    } else {
      words = [];
      local = "";
    }
    dot = false;
  }
}

export function* visibleTokens(headers: Uint8Array) {
  const block = new TextDecoder().decode(headers).replaceAll(/\r?\n(?=[ \t])/g, "");
  for (const field of block.split(/\r?\n/)) {
    const name = /^(?:to|cc)[ \t]*:/i.exec(field);
    if (name) {
      yield* addresses(field.slice(name[0].length));
    }
  }
}
