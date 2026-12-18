import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SIDECAR_DIR } from './compat/paths.js';

/**
 * postject bundles LIEF, whose ELF parser emits harmless `.note*` section-name warnings on Linux.
 * buildBinary.mjs strips only those exact lines so real warnings and errors still surface verbatim.
 */

const { filterLiefNoise } = (await import(
  pathToFileURL(join(SIDECAR_DIR, 'scripts', 'filterPostjectOutput.mjs')).href
)) as {
  filterLiefNoise: (text: string) => { kept: string; dropped: number };
};

const NOTE_100 = "warning: Can't find string offset for section name '.note.100'";
const NOTE_BARE = "warning: Can't find string offset for section name '.note'";

test('filterLiefNoise: empty string returns empty output with zero dropped', () => {
  assert.deepEqual(filterLiefNoise(''), { kept: '', dropped: 0 });
});

test('filterLiefNoise: drops the exact .note LIEF warning lines with and without trailing newline', () => {
  assert.deepEqual(filterLiefNoise(`${NOTE_100}\n${NOTE_BARE}\n`), { kept: '', dropped: 2 });
  assert.deepEqual(filterLiefNoise(NOTE_100), { kept: '', dropped: 1 });
  assert.deepEqual(filterLiefNoise(`${NOTE_BARE}\r\n`), { kept: '', dropped: 1 });
});

test('filterLiefNoise: keeps real errors, other warnings, and non-.note section names verbatim', () => {
  const lines = [
    'Error: Cannot find sentinel NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 in binary',
    "warning: Segment '__LINKEDIT' is empty",
    "warning: Can't find string offset for section name '.text'",
    "warning: Can't find string offset for section name 'note.100'",
    "warning: Can't find string offset for section name '.note.100' (unexpected)",
  ];
  const input = `${lines.join('\n')}\n`;
  assert.deepEqual(filterLiefNoise(input), { kept: input, dropped: 0 });
});

test('filterLiefNoise: preserves line order and final newline state around dropped lines', () => {
  const withNewline = [
    'Start injection...',
    NOTE_100,
    'warning: unrelated LIEF diagnostic',
    NOTE_BARE,
    'Error: injection failed',
    '',
  ].join('\n');
  assert.deepEqual(filterLiefNoise(withNewline), {
    kept: 'Start injection...\nwarning: unrelated LIEF diagnostic\nError: injection failed\n',
    dropped: 2,
  });

  const withoutNewlineMiddle = ['Start injection...', NOTE_100, 'Done'].join('\n');
  assert.deepEqual(filterLiefNoise(withoutNewlineMiddle), {
    kept: 'Start injection...\nDone',
    dropped: 1,
  });

  const withoutNewlineEnd = ['Start injection...', NOTE_BARE].join('\n');
  assert.deepEqual(filterLiefNoise(withoutNewlineEnd), {
    kept: 'Start injection...\n',
    dropped: 1,
  });

  const withoutNewlineStart = [NOTE_100, 'Done'].join('\n');
  assert.deepEqual(filterLiefNoise(withoutNewlineStart), {
    kept: 'Done',
    dropped: 1,
  });

  assert.deepEqual(filterLiefNoise('\n'), { kept: '\n', dropped: 0 });
});

test('filterLiefNoise: a line with extra trailing whitespace after the quote is not the known warning', () => {
  const odd = `${NOTE_100}\t\n${NOTE_BARE}   \n`;
  assert.deepEqual(filterLiefNoise(odd), { kept: odd, dropped: 0 });
});
