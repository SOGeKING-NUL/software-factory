/**
 * A small terminal emulator: turns a program's output into rows of styled cells. It covers what
 * shells and full-screen command-line programs use (cursor movement, erasing, scroll regions,
 * the alternate screen, 256 and true colors, wide characters) and ignores the rest. It keeps no
 * DOM, so tests and the chat view read it too.
 */

/** 0 to 255 is the palette; a string is an exact `#rrggbb`. */
export type Color = number | string;
export type Style = {
  fg?: Color;
  bg?: Color;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  inverse?: boolean;
};
/** `ch` is empty in the right half of a wide character. */
export type Cell = { ch: string; style: Style };
/** The same object for as long as the line exists; `version` grows when it changes. */
export type Row = { cells: Cell[]; version: number };

const PLAIN: Style = {};
const MAX_PENDING = 65_536;
const ESC = "\u001b";

const WIDE =
  /^[ᄀ-ᅟ⺀-〾ぁ-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]$/u;
const JOINS = /^(?:\p{M}|\u200b|\u200c|\u200d|[\ufe00-\ufe0f])$/u;

// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences start with one
const CSI = /^\u001b\[([<=>?]?)([0-9:;]*)([ -/]*)([@-~])/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: as above
const STRING = /^\u001b[\]PX^_][\s\S]*?(?:\u0007|\u001b\\)/;

export function createScreen(
  size: { cols: number; rows: number },
  options: { scrollback?: number; onReply?: (data: string) => void } = {},
) {
  const limit = options.scrollback ?? 5000;
  let { cols, rows } = size;
  let style = PLAIN;
  let pending = "";
  /** Where the next character goes. `col` may be `cols`: the line wraps when one comes. */
  let row = 0;
  let col = 0;
  let top = 0;
  let bottom = rows - 1;
  let saved = { row: 0, col: 0, style: PLAIN };
  let wrap = true;
  let cursorVisible = true;
  let appCursor = false;
  let bracketedPaste = false;

  const blank = (): Row => ({
    cells: Array.from({ length: cols }, () => ({ ch: " ", style: PLAIN })),
    version: 0,
  });
  const blanks = () => Array.from({ length: rows }, blank);
  let grid = blanks();
  let history: Row[] = [];
  let dropped = 0;
  let main: { grid: Row[]; row: number; col: number } | undefined;

  const line = (at = row) => grid[at] as Row;
  const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));

  function scroll(from: number, to: number, count: number) {
    const n = Math.min(Math.abs(count), to - from + 1);
    const fresh = Array.from({ length: n }, blank);
    if (count > 0) {
      const gone = grid.splice(from, n);
      grid.splice(to - n + 1, 0, ...fresh);
      if (from === 0 && !main) {
        history.push(...gone);
        const over = history.length - limit;
        if (over > 0) {
          history = history.slice(over);
          dropped += over;
        }
      }
    } else {
      grid.splice(to - n + 1, n);
      grid.splice(from, 0, ...fresh);
    }
  }

  function lineFeed() {
    if (row === bottom) scroll(top, bottom, 1);
    else if (row < rows - 1) row++;
  }

  /** The line, to be changed: text past the edge is from before the pane narrowed, so it goes. */
  function edit(at = row) {
    const target = line(at);
    if (target.cells.length > cols) target.cells.length = cols;
    target.version++;
    return target;
  }

  function erase(at: number, from: number, to: number) {
    const target = edit(at);
    for (let c = from; c < to; c++) target.cells[c] = { ch: " ", style: eraseStyle() };
  }
  const eraseStyle = (): Style => (style.bg === undefined ? PLAIN : { bg: style.bg });

  function put(ch: string) {
    if (JOINS.test(ch)) {
      const before = line().cells[Math.min(col, cols) - 1];
      if (before && before.ch.length < 16) {
        before.ch += ch;
        line().version++;
      }
      return;
    }
    const width = WIDE.test(ch) && cols > 1 ? 2 : 1;
    if (col + width > cols) {
      if (wrap) {
        col = 0;
        lineFeed();
      } else col = cols - width;
    }
    const target = edit();
    target.cells[col] = { ch, style };
    if (width === 2) target.cells[col + 1] = { ch: "", style };
    col += width;
  }

  function sgr(text: string) {
    const codes = text.split(/[;:]/).map(Number);
    const next: Style = { ...style };
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i] as number;
      if (code === 0) {
        for (const key of Object.keys(next) as (keyof Style)[]) delete next[key];
      } else if (code === 1) next.bold = true;
      else if (code === 2) next.dim = true;
      else if (code === 3) next.italic = true;
      else if (code === 4) next.underline = true;
      else if (code === 7) next.inverse = true;
      else if (code === 9) next.strike = true;
      else if (code === 22) {
        delete next.bold;
        delete next.dim;
      } else if (code === 23) delete next.italic;
      else if (code === 24) delete next.underline;
      else if (code === 27) delete next.inverse;
      else if (code === 29) delete next.strike;
      else if (code === 39) delete next.fg;
      else if (code === 49) delete next.bg;
      else if (code >= 30 && code <= 37) next.fg = code - 30;
      else if (code >= 90 && code <= 97) next.fg = code - 82;
      else if (code >= 40 && code <= 47) next.bg = code - 40;
      else if (code >= 100 && code <= 107) next.bg = code - 92;
      else if (code === 38 || code === 48) {
        const key = code === 38 ? "fg" : "bg";
        const byte = (n: number | undefined) => clamp(Math.trunc(n || 0), 0, 255);
        if (codes[i + 1] === 5) {
          next[key] = byte(codes[i + 2]);
          i += 2;
        } else if (codes[i + 1] === 2) {
          const rgb = [codes[i + 2], codes[i + 3], codes[i + 4]].map(byte);
          next[key] = `#${rgb.map((n) => n.toString(16).padStart(2, "0")).join("")}`;
          i += 4;
        }
      }
    }
    style = Object.keys(next).length ? next : PLAIN;
  }

  function alternate(on: boolean) {
    if (on === (main !== undefined)) return;
    if (on) {
      main = { grid, row, col };
      grid = blanks();
    } else if (main) {
      ({ grid, row, col } = main);
      main = undefined;
      fit();
    }
    top = 0;
    bottom = rows - 1;
  }

  function setMode(prefix: string, codes: number[], on: boolean) {
    if (prefix !== "?") return;
    for (const code of codes) {
      if (code === 1) appCursor = on;
      else if (code === 7) wrap = on;
      else if (code === 25) cursorVisible = on;
      else if (code === 47 || code === 1047 || code === 1049) alternate(on);
      else if (code === 2004) bracketedPaste = on;
    }
  }

  function csi(prefix: string, text: string, middle: string, final: string) {
    if (final === "m" && !prefix && !middle) {
      sgr(text);
      return;
    }
    const codes = text.split(";").map((t) => Number.parseInt(t, 10) || 0);
    if (final === "h" || final === "l") {
      setMode(prefix, codes, final === "h");
      return;
    }
    if (prefix || middle) return;
    const first = codes[0] as number;
    const n = Math.min(Math.max(1, first), 9999);
    const at = Math.min(col, cols - 1);
    switch (final) {
      case "A":
        row = Math.max(row >= top ? top : 0, row - n);
        break;
      case "B":
      case "e":
        row = Math.min(row <= bottom ? bottom : rows - 1, row + n);
        break;
      case "C":
      case "a":
        col = Math.min(cols - 1, at + n);
        break;
      case "D":
        col = Math.max(0, at - n);
        break;
      case "E":
        row = Math.min(rows - 1, row + n);
        col = 0;
        break;
      case "F":
        row = Math.max(0, row - n);
        col = 0;
        break;
      case "G":
      case "`":
        col = clamp(n - 1, 0, cols - 1);
        break;
      case "d":
        row = clamp(n - 1, 0, rows - 1);
        break;
      case "H":
      case "f":
        row = clamp(n - 1, 0, rows - 1);
        col = clamp((codes[1] || 1) - 1, 0, cols - 1);
        break;
      case "J":
        if (first === 0) {
          erase(row, at, cols);
          for (let r = row + 1; r < rows; r++) erase(r, 0, cols);
        } else if (first === 1) {
          for (let r = 0; r < row; r++) erase(r, 0, cols);
          erase(row, 0, at + 1);
        } else if (first === 2) for (let r = 0; r < rows; r++) erase(r, 0, cols);
        else if (first === 3) {
          dropped += history.length;
          history = [];
        }
        break;
      case "K":
        if (first === 0) erase(row, at, cols);
        else if (first === 1) erase(row, 0, at + 1);
        else if (first === 2) erase(row, 0, cols);
        break;
      case "X":
        erase(row, at, Math.min(cols, at + n));
        break;
      case "@":
      case "P": {
        const { cells } = edit();
        const count = Math.min(n, cols - at);
        const spaces = Array.from({ length: count }, () => ({ ch: " ", style: eraseStyle() }));
        if (final === "@") {
          cells.splice(at, 0, ...spaces);
          cells.length = cols;
        } else {
          cells.splice(at, count);
          cells.push(...spaces);
        }
        break;
      }
      case "L":
        if (row >= top && row <= bottom) scroll(row, bottom, -n);
        break;
      case "M":
        if (row >= top && row <= bottom) deleteLines(n);
        break;
      case "S":
        scroll(top, bottom, n);
        break;
      case "T":
        scroll(top, bottom, -n);
        break;
      case "r": {
        const low = clamp(first || 1, 1, rows) - 1;
        const high = clamp(codes[1] || rows, 1, rows) - 1;
        if (low < high) {
          top = low;
          bottom = high;
          row = 0;
          col = 0;
        }
        break;
      }
      case "s":
        saved = { row, col, style };
        break;
      case "u":
        ({ row, col, style } = saved);
        row = Math.min(row, rows - 1);
        break;
      case "n":
        if (first === 6) options.onReply?.(`${ESC}[${row + 1};${at + 1}R`);
        else if (first === 5) options.onReply?.(`${ESC}[0n`);
        break;
      case "c":
        options.onReply?.(`${ESC}[?1;2c`);
        break;
    }
  }

  /** Deleted lines are gone; only lines that scroll off the top are kept. */
  function deleteLines(n: number) {
    const count = Math.min(n, bottom - row + 1);
    grid.splice(row, count);
    grid.splice(bottom - count + 1, 0, ...Array.from({ length: count }, blank));
  }

  function escapeCode(final: string) {
    switch (final) {
      case "7":
        saved = { row, col, style };
        break;
      case "8":
        ({ row, col, style } = saved);
        row = Math.min(row, rows - 1);
        break;
      case "D":
        lineFeed();
        break;
      case "E":
        col = 0;
        lineFeed();
        break;
      case "M":
        if (row === top) scroll(top, bottom, -1);
        else if (row > 0) row--;
        break;
      case "c":
        reset();
        break;
    }
  }

  function reset() {
    style = PLAIN;
    row = 0;
    col = 0;
    top = 0;
    bottom = rows - 1;
    saved = { row: 0, col: 0, style: PLAIN };
    wrap = true;
    cursorVisible = true;
    appCursor = false;
    bracketedPaste = false;
    main = undefined;
    grid = blanks();
  }

  /**
   * Makes the rows of the current grid fit the size. Long lines are not wrapped again: they run past
   * the edge, and are whole again when the pane widens. A full-screen program draws its own anew.
   */
  function fit() {
    const size = (r: Row) => {
      while (r.cells.length < cols) r.cells.push({ ch: " ", style: PLAIN });
      if (main && r.cells.length > cols) {
        r.cells.length = cols;
        r.version++;
      }
    };
    grid.forEach(size);
    while (grid.length > rows) {
      // Empty lines below the cursor go first; then the top line moves into the scrollback.
      if (grid.length - 1 > row) grid.pop();
      else {
        const gone = grid.shift() as Row;
        if (!main) history.push(gone);
        row--;
      }
    }
    while (grid.length < rows) grid.push(blank());
    row = clamp(row, 0, rows - 1);
    col = clamp(col, 0, cols);
  }

  function write(data: string) {
    let text = pending + data;
    pending = "";
    while (text) {
      const ch = text[0] as string;
      if (ch !== ESC) {
        const code = text.codePointAt(0) as number;
        const whole = String.fromCodePoint(code);
        // Half of a pair at the end of a chunk: the rest comes with the next one.
        if (text.length === 1 && code >= 0xd800 && code <= 0xdbff) {
          pending = text;
          return;
        }
        text = text.slice(whole.length);
        if (code >= 32 && code !== 127) put(whole);
        else if (ch === "\n" || ch === "\v" || ch === "\f") lineFeed();
        else if (ch === "\r") col = 0;
        else if (ch === "\b") col = Math.max(0, Math.min(col, cols - 1) - 1);
        else if (ch === "\t") col = Math.min(cols - 1, (Math.floor(col / 8) + 1) * 8);
        continue;
      }
      const second = text[1];
      if (second === "[") {
        const m = CSI.exec(text);
        if (m) {
          csi(m[1] as string, m[2] as string, m[3] as string, m[4] as string);
          text = text.slice(m[0].length);
          continue;
        }
        // biome-ignore lint/suspicious/noControlCharactersInRegex: an unfinished sequence
        if (!/^\u001b\[[0-?]*[ -/]*$/.test(text)) {
          text = text.slice(2);
          continue;
        }
      } else if (second !== undefined && "]PX^_".includes(second)) {
        // Titles, clipboard access and the like: read past, never acted on.
        const m = STRING.exec(text);
        if (m) {
          text = text.slice(m[0].length);
          continue;
        }
      } else if (second !== undefined && "()*+-./#% ".includes(second)) {
        if (text.length > 2) {
          text = text.slice(3);
          continue;
        }
      } else if (second !== undefined) {
        escapeCode(second);
        text = text.slice(2);
        continue;
      }
      // Unfinished: wait for the rest, but not for ever.
      if (text.length <= MAX_PENDING) pending = text;
      return;
    }
  }

  return {
    write,
    reset() {
      reset();
      pending = "";
      dropped = 0;
      history = [];
    },
    resize(next: { cols: number; rows: number }) {
      if (next.cols === cols && next.rows === rows) return;
      ({ cols, rows } = next);
      fit();
      top = 0;
      bottom = rows - 1;
    },
    get size() {
      return { cols, rows };
    },
    /** Every line, oldest first: the scrollback, then the screen. */
    rows: (): readonly Row[] => (main ? grid : [...history, ...grid]),
    /** Counts every line there has been up to the cursor's, dropped ones included. */
    get lineCount() {
      return dropped + history.length + (main ? main.row : row) + 1;
    },
    /** The text of lines `from` (a former `lineCount`) up to the cursor's. */
    textFrom(from: number): string {
      const all = [...history, ...(main?.grid ?? grid)];
      return all
        .slice(Math.max(0, from - dropped), this.lineCount - dropped)
        .map(rowText)
        .join("\n");
    },
    get cursor() {
      return {
        row: (main ? 0 : history.length) + row,
        col: Math.min(col, cols - 1),
        visible: cursorVisible,
      };
    },
    /** A program has the whole screen to itself, as editors do. */
    get fullScreen() {
      return main !== undefined;
    },
    get appCursor() {
      return appCursor;
    },
    get bracketedPaste() {
      return bracketedPaste;
    },
  };
}

export type Screen = ReturnType<typeof createScreen>;

export const rowText = (row: Row): string =>
  row.cells
    .map((c) => c.ch)
    .join("")
    .trimEnd();

/** Cells with the same look, joined: what a renderer draws as one piece. */
export function runs(row: Row): { text: string; style: Style }[] {
  const out: { text: string; style: Style }[] = [];
  for (const { ch, style } of row.cells) {
    const last = out.at(-1);
    if (last && last.style === style) last.text += ch;
    else out.push({ text: ch, style });
  }
  const last = out.at(-1);
  if (last && last.style === PLAIN) last.text = last.text.trimEnd();
  return out;
}

/** Places of `query` in the lines, case ignored. `col` counts UTF-16 units of the line's text. */
export function findInRows(
  rows: readonly Row[],
  query: string,
): { row: number; col: number; length: number }[] {
  const needle = query.toLowerCase();
  if (!needle) return [];
  const out: { row: number; col: number; length: number }[] = [];
  rows.forEach((r, row) => {
    const text = rowText(r).toLowerCase();
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length))
      out.push({ row, col: at, length: needle.length });
  });
  return out;
}

const CUBE = [0, 95, 135, 175, 215, 255];
/** A palette color as CSS. The first 16 follow the theme. */
export function cssColor(color: Color): string {
  if (typeof color === "string") return color;
  if (color < 16) return `var(--ws-ansi-${color})`;
  if (color >= 232) {
    const level = 8 + (color - 232) * 10;
    return `rgb(${level} ${level} ${level})`;
  }
  const n = color - 16;
  return `rgb(${CUBE[Math.floor(n / 36)]} ${CUBE[Math.floor(n / 6) % 6]} ${CUBE[n % 6]})`;
}

// ---- input ------------------------------------------------------------------------------

type Key = { key: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean };

const NAMED: Record<string, string> = {
  Enter: "\r",
  Backspace: "\u007f",
  Tab: "\t",
  Escape: ESC,
  Insert: `${ESC}[2~`,
  Delete: `${ESC}[3~`,
  PageUp: `${ESC}[5~`,
  PageDown: `${ESC}[6~`,
  F1: `${ESC}OP`,
  F2: `${ESC}OQ`,
  F3: `${ESC}OR`,
  F4: `${ESC}OS`,
  F5: `${ESC}[15~`,
  F6: `${ESC}[17~`,
  F7: `${ESC}[18~`,
  F8: `${ESC}[19~`,
  F9: `${ESC}[20~`,
  F10: `${ESC}[21~`,
  F11: `${ESC}[23~`,
  F12: `${ESC}[24~`,
};
const ARROWS: Record<string, string> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
  Home: "H",
  End: "F",
};

/**
 * What a key press sends to the program, or nothing when the key isn't the terminal's: Command
 * shortcuts belong to the app, and plain text arrives as text input instead.
 */
export function keyInput(e: Key, appCursor: boolean): string | undefined {
  if (e.metaKey) return;
  const arrow = ARROWS[e.key];
  if (arrow) {
    const modifier = 1 + (e.shiftKey ? 1 : 0) + (e.altKey ? 2 : 0) + (e.ctrlKey ? 4 : 0);
    if (modifier > 1) return `${ESC}[1;${modifier}${arrow}`;
    return `${ESC}${appCursor ? "O" : "["}${arrow}`;
  }
  if (e.key === "Tab" && e.shiftKey) return `${ESC}[Z`;
  if (e.key === "Enter" && (e.shiftKey || e.altKey)) return `${ESC}\r`;
  const named = NAMED[e.key];
  if (named) return e.altKey ? ESC + named : named;
  if (e.ctrlKey && !e.altKey && e.key.length === 1) {
    const code = e.key.toUpperCase().charCodeAt(0);
    if (code === 32) return "\u0000";
    if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  }
}

/** Pasted text as a program expects it. It can't end the paste early and go on as typed keys. */
export function pasteInput(text: string, bracketed: boolean): string {
  const body = text.replace(/\r\n?|\n/g, "\r").replaceAll(ESC, "");
  return bracketed ? `${ESC}[200~${body}${ESC}[201~` : body;
}
