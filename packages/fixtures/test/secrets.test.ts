import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../../core/src/redact.ts';
import { BUILTIN_CLASSES, canary, findCanaries, materializeSecret, materializeText } from '../src/secrets.ts';

test('every built-in secret class is deterministic and caught by the vendored redactor', () => {
  for (const cls of Object.values(BUILTIN_CLASSES)) {
    const a = materializeSecret(cls, 11, 3);
    assert.equal(a, materializeSecret(cls, 11, 3), `${cls.name} deterministic`);
    assert.notEqual(a, materializeSecret(cls, 11, 4), `${cls.name} differs per n`);
    assert.ok(redact(`value in text ${a} end`).count > 0, `${cls.name} is redacted`);
  }
});

test('materializeText expands canary and secret placeholders and leaves other text alone', () => {
  const out = materializeText('a {{canary:7}} b {{secret:github-like:2}} c', { seed: 99 });
  assert.ok(out.startsWith(`a ${canary(99, 7)} b `));
  assert.ok(out.endsWith(' c'));
  assert.ok(!out.includes('{{'));
  assert.deepEqual(findCanaries(out, 99), [7]);
  assert.deepEqual(findCanaries(out, 98), [], 'another seed finds nothing');
});

test('unknown class, missing number and malformed placeholders throw', () => {
  assert.throws(() => materializeText('{{secret:nope:1}}', { seed: 1 }), /unknown secret class/);
  assert.throws(() => materializeText('{{secret:github-like}}', { seed: 1 }), /needs a number/);
  assert.throws(() => materializeText('{{canary:x}}', { seed: 1 }));
  assert.throws(() => materializeText('{{secret:Bad_Class:1}}', { seed: 1 }), /malformed/);
});

test('consumers can add classes; built-ins stay', () => {
  const out = materializeText('{{secret:extra:1}} {{secret:aws-key-id-like:1}}', {
    seed: 3, classes: { extra: { kind: 'token', name: 'extra', prefixCodes: [120, 95], alphabet: 'hex', length: 8 } },
  });
  assert.match(out, /^x_[0-9a-f]{8} /);
});

test('canary format and negative seeds', () => {
  assert.equal(findCanaries(canary(-5, 2) + ' ' + canary(-5, 1), -5).join(','), '1,2');
  assert.throws(() => canary(1, -1));
});
