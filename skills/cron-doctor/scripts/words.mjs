// Small readings of text that both the readers and the report need. Nothing here is printed as it was found.
export function exitWords(code) {
  const meaning = { 126: 'the file may not be run', 127: 'a command was not found', 137: 'it was killed, often because memory ran out', 143: 'it was stopped from outside' }[code];
  return `ended with exit code ${code}${meaning ? ` (${meaning})` : ''}`;
}

const ERROR_START = /^\W{0,4}(error|fatal|exception|panic|traceback|uncaught \w+)\b\s*[:\](]|^traceback \(most recent|^[\w./-]+: (line \d+: )?[\w./-]+: (command )?not found|^\w*(error|exception): |^i (couldn['’]t|could not|was unable to|wasn['’]t able to|failed to|can['’]?t|cannot) |^(unable|failed) to /i;
const ERROR_ANYWHERE = /command not found|permission denied|token (has )?expired|not logged in|unauthorized|invalid api key|connection refused|no such file or directory/i;

export function readsLikeError(text) {
  const start = String(text ?? '').trim();
  if (/^errors?\W+(0|no|none)\b/i.test(start)) return false;
  return ERROR_START.test(start) || (start.length < 200 && ERROR_ANYWHERE.test(start));
}

const SHELLS = /^(\/usr)?(\/bin\/)?(ba|z|da)?sh$/;

// The same command written for two schedulers: without the shell around it and without the log file behind it.
export function sameCommand(command) {
  let text = Array.isArray(command) ? (SHELLS.test(command[0]) && /^-\w*c$/.test(command[1] ?? '') && command.length === 3 ? command[2] : command.join(' ')) : String(command);
  text = text.replace(/\s+/g, ' ').trim();
  for (let before = null; before !== text;) {
    before = text;
    text = text.replace(/\s*(\d?&?>>?\s*(&\d|"[^"]*"|'[^']*'|[^\s"'<>|;&]+))$/, '').trim();
  }
  return text;
}

const INTERPRETERS = /^(node|bun|deno|python[\d.]*|ruby|perl|php|bash|sh|zsh|tsx|uv|npx)$/;
const WRAPPERS = /^(env|nice|ionice|nohup|time|timeout|flock|sudo|chronic|exec|run|\d+[smh]?|-\S*|[A-Za-z_]\w*=\S*)$/;
const base = (word) => word.replace(/^["']|["']$/g, '').split('/').at(-1);

// The part of a command people know it by: the script's file name, never its arguments.
export function commandName(command) {
  const wrapped = /run-log\.mjs["']?\s+wrap\s+.*?--name[= ]["']?([\w.-]+)/.exec(command);
  if (wrapped) return wrapped[1];
  const pieces = command.split(/&&|;|\|\|?/).map((piece) => piece.trim()).filter((piece) => piece && !/^(cd|source|\.|export|set|test|\[|sleep)\s/.test(piece));
  const words = (pieces[0] ?? command).split(/\s+/);
  let locked = false;
  let program = null;
  for (const word of words) {
    const name = base(word);
    if (locked) { locked = word.startsWith('-'); continue; }
    if (name === 'flock') { locked = true; continue; }
    if (WRAPPERS.test(name)) continue;
    if (INTERPRETERS.test(name)) { program = name; continue; }
    if (word.endsWith('.lock')) continue;
    if (/^[\w.@+-]+$/.test(name)) return name;
    break;
  }
  return program ?? (base(words[0]).replace(/[^\w.@+-].*$/, '') || 'command');
}
