import assert from 'node:assert/strict';
import { test } from 'node:test';
import { projectConsumerAliases } from '../../bootstrap/src/consumer-package-aliases.mjs';

const aliases = { 'branch:start': 'fixture branch command', 'lint:branch': 'fixture lint command' };

test('adds missing aliases without changing existing package bytes', () => {
  const input = Buffer.from('{\n  "name": "consumer",\n  "scripts": { "test": "echo untouched" },\n  "other": [1, {"x": "}"}]\n}\n');
  const output = projectConsumerAliases(input, aliases);
  const doc = JSON.parse(output);
  assert.deepEqual(doc.scripts, { test: 'echo untouched', ...aliases });
  assert.equal(output.toString().replace(',"branch:start":"fixture branch command","lint:branch":"fixture lint command"', ''), input.toString());
});

test('adds scripts property while retaining all original bytes', () => {
  const input = Buffer.from('{"name":"consumer", "nested":{"scripts":{}}}\n');
  const output = projectConsumerAliases(input, aliases);
  assert.deepEqual(JSON.parse(output).scripts, aliases);
  assert.equal(output.toString().replace(',"scripts":{"branch:start":"fixture branch command","lint:branch":"fixture lint command"}', ''), input.toString());
});

test('rejects existing aliases and ambiguous duplicate keys without changing input', () => {
  for (const text of ['{"scripts":{"branch:start":"custom"}}', '{"scripts":{},"scripts":{}}', '{"scripts":{"test":"a","test":"b"}}', '{"scripts":null}', '{"name":"x",}']) {
    const input = Buffer.from(text); const before = Buffer.from(input);
    assert.throws(() => projectConsumerAliases(input, aliases));
    assert.deepEqual(input, before);
  }
});

test('accepts already installed aliases only when explicit previous ownership matches', () => {
  const original = Buffer.from('{"scripts":{"branch:start":"old-start","lint:branch":"old-lint","test":"owner"},"private":true}');
  const prior = { 'branch:start': 'old-start', 'lint:branch': 'old-lint' };
  const output = projectConsumerAliases(original, aliases, prior);
  assert.deepEqual(JSON.parse(output).scripts, { ...aliases, test: 'owner' });
  assert.throws(() => projectConsumerAliases(original, aliases, { ...prior, 'lint:branch': 'wrong' }));
  assert.equal(original.toString(), '{"scripts":{"branch:start":"old-start","lint:branch":"old-lint","test":"owner"},"private":true}');
});

test('handles escaped keys, braces in strings and an empty scripts object', () => {
  const input = Buffer.from('{"scrip\\u0074s": {  }, "x": "\\\"}[]"}');
  const output = projectConsumerAliases(input, aliases);
  assert.deepEqual(JSON.parse(output).scripts, aliases);
  assert.equal(output.toString().replace('"branch:start":"fixture branch command","lint:branch":"fixture lint command"', ''), input.toString());
  assert.throws(() => projectConsumerAliases(Buffer.from('{"scripts":{},"scrip\\u0074s":{}}'), aliases));
});

test('rejects invalid encoding, byte order marks and oversized input', () => {
  for (const input of [Buffer.from([0xff]), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}')]), Buffer.alloc(1024 * 1024 + 1)]) {
    assert.throws(() => projectConsumerAliases(input, aliases));
  }
});

test('updates only the owned value spans and retains other edits', () => {
  const input = Buffer.from('{ "scripts" : { "branch:start" : "old-start", "extra": "new owner edit", "lint:branch" : "old-lint" }, "version" : "2" }\n');
  const output = projectConsumerAliases(input, aliases, { 'branch:start': 'old-start', 'lint:branch': 'old-lint' });
  assert.equal(output.toString(), input.toString().replace('"old-start"', JSON.stringify(aliases['branch:start'])).replace('"old-lint"', JSON.stringify(aliases['lint:branch'])));
});
