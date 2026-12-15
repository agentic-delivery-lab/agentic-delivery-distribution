// Package-edit mechanics only. This function does not admit a source or execute a command.
const names = ['branch:start', 'lint:branch'];
const fail = (message) => { throw new Error(`Consumer package aliases: ${message}`); };

function commands(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length
    && names.every((name) => Object.hasOwn(value, name) && typeof value[name] === 'string'
      && value[name].length > 0 && value[name].length <= 4096);
}

// JSON.parse establishes syntax first; this scan preserves the original text
// and records top-level value spans without rewriting unrelated workfile data.
function objectMembers(text, start) {
  let i = start;
  const whitespace = () => { while (/[\x20\t\r\n]/u.test(text[i] ?? '') && i < text.length) i++; };
  const stringEnd = () => {
    i++; while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i++] === '"') return;
    }
    fail('unterminated string');
  };
  const valueEnd = () => {
    if (text[i] === '"') { stringEnd(); return; }
    if (text[i] === '{' || text[i] === '[') {
      let depth = 0;
      do {
        const char = text[i];
        if (char === '"') { stringEnd(); continue; }
        if (char === '{' || char === '[') depth++;
        if (char === '}' || char === ']') depth--;
        i++;
      } while (depth && i < text.length);
      return;
    }
    while (i < text.length && !/[\x20\t\r\n,}\]]/u.test(text[i])) i++;
  };
  if (text[i++] !== '{') fail('expected object');
  const members = new Map();
  whitespace();
  while (text[i] !== '}') {
    const begin = i; stringEnd();
    const key = JSON.parse(text.slice(begin, i));
    if (members.has(key)) fail(`duplicate key ${key}`);
    whitespace(); i++; whitespace(); // colon and whitespace, already validated
    const valueStart = i; valueEnd();
    members.set(key, { start: valueStart, end: i });
    whitespace();
    if (text[i] === ',') { i++; whitespace(); } else break;
  }
  if (text[i] !== '}') fail('invalid object boundary');
  return { members, end: i };
}

export function projectConsumerAliases(input, desired, previous = null) {
  if (!Buffer.isBuffer(input) || input.length > 1024 * 1024) fail('package must be a bounded byte buffer');
  if (input.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) fail('byte order marks are unsupported');
  if (!commands(desired) || (previous !== null && !commands(previous))) fail('unsupported alias contract');
  let text, document;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(input);
    document = JSON.parse(text);
  } catch { fail('package must be valid UTF-8 JSON'); }
  if (!document || typeof document !== 'object' || Array.isArray(document)) fail('package must be an object');
  const rootStart = text.search(/\S/u);
  const root = objectMembers(text, rootStart);
  const scriptsMember = root.members.get('scripts');
  if (!scriptsMember) {
    if (previous) fail('owned aliases are missing');
    const addition = `${root.members.size ? ',' : ''}"scripts":${JSON.stringify(desired)}`;
    return Buffer.from(`${text.slice(0, root.end)}${addition}${text.slice(root.end)}`);
  }
  if (!document.scripts || typeof document.scripts !== 'object' || Array.isArray(document.scripts)) fail('scripts must be an object');
  const scripts = objectMembers(text, scriptsMember.start);
  const edits = [];
  for (const name of names) {
    const member = scripts.members.get(name);
    if (previous) {
      if (!member || document.scripts[name] !== previous[name]) fail(`previously owned alias changed: ${name}`);
      edits.push({ ...member, replacement: JSON.stringify(desired[name]) });
    } else if (member) fail(`unowned alias already exists: ${name}`);
  }
  if (!previous) {
    const addition = names.map((name) => `${JSON.stringify(name)}:${JSON.stringify(desired[name])}`).join(',');
    edits.push({ start: scripts.end, end: scripts.end, replacement: `${scripts.members.size ? ',' : ''}${addition}` });
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    text = `${text.slice(0, edit.start)}${edit.replacement}${text.slice(edit.end)}`;
  }
  return Buffer.from(text);
}
