import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compileFilter, FilterCompileError } from '../src/filter/engine.js';

describe('go-cqhttp compatible filter engine', () => {
  it('supports implicit .eq and implicit .and on top-level keys', () => {
    const f = compileFilter({
      post_type: 'message',
      message_type: 'group',
      group_id: 123456,
    });

    assert.equal(
      f.match({ post_type: 'message', message_type: 'group', group_id: 123456 }),
      true
    );
    assert.equal(
      f.match({ post_type: 'message', message_type: 'group', group_id: 999999 }),
      false
    );
    assert.equal(
      f.match({ post_type: 'message', message_type: 'private', group_id: 123456 }),
      false
    );
  });

  it('supports .regex including Go RE2 leading inline flags like (?i)', () => {
    const f = compileFilter({
      message_type: 'private',
      raw_message: {
        '.regex': '(?i)^(!!|/|ping\\b)',
      },
    });

    assert.equal(f.match({ message_type: 'private', raw_message: '/help' }), true);
    assert.equal(f.match({ message_type: 'private', raw_message: '!!status' }), true);
    assert.equal(f.match({ message_type: 'private', raw_message: 'PING me' }), true);
    assert.equal(f.match({ message_type: 'private', raw_message: 'hello' }), false);
    assert.equal(f.match({ message_type: 'private' }), false);
  });

  it('supports .contains, .in (array & string), .neq, and .not', () => {
    const f = compileFilter({
      group_id: { '.in': [100, 200, 300] },
      raw_message: { '.contains': '菜单' },
      sender: {
        user_id: {
          '.not': { '.eq': 10000 },
        },
        role: { '.neq': 'member' },
      },
    });

    assert.equal(
      f.match({
        group_id: 200,
        raw_message: '查看菜单请回复',
        sender: { user_id: 12345, role: 'admin' },
      }),
      true
    );
    assert.equal(
      f.match({
        group_id: 200,
        raw_message: '查看菜单请回复',
        sender: { user_id: 10000, role: 'admin' },
      }),
      false
    );
    assert.equal(
      f.match({
        group_id: 200,
        raw_message: '查看菜单请回复',
        sender: { user_id: 12345, role: 'member' },
      }),
      false
    );

    const strIn = compileFilter({
      tag: { '.in': 'alpha,beta,gamma' },
    });
    assert.equal(strIn.match({ tag: 'beta' }), true);
    assert.equal(strIn.match({ tag: 'delta' }), false);
  });

  it('supports .or and explicit .and', () => {
    const f = compileFilter({
      '.or': [
        { post_type: 'meta_event' },
        {
          '.and': {
            post_type: 'message',
            message_type: 'group',
            raw_message: { '.regex': '^#' },
          },
        },
      ],
    });

    assert.equal(f.match({ post_type: 'meta_event', meta_event_type: 'heartbeat' }), true);
    assert.equal(
      f.match({ post_type: 'message', message_type: 'group', raw_message: '#ping' }),
      true
    );
    assert.equal(
      f.match({ post_type: 'message', message_type: 'group', raw_message: 'ping' }),
      false
    );
  });

  it('supports GJSON-style dot paths and array indexing', () => {
    const f = compileFilter({
      'sender.user_id': 42,
      'message.0.type': 'text',
      'message.0.data.text': { '.regex': '^hello' },
      'message.#': 2,
    });

    assert.equal(
      f.match({
        sender: { user_id: 42 },
        message: [
          { type: 'text', data: { text: 'hello world' } },
          { type: 'image', data: { file: 'a.png' } },
        ],
      }),
      true
    );
    assert.equal(
      f.match({
        sender: { user_id: 42 },
        message: [{ type: 'text', data: { text: 'hello world' } }],
      }),
      false
    );
  });

  it('handles missing fields consistently with go-cqhttp', () => {
    const neqFilter = compileFilter({ 'sender.user_id': { '.neq': 10000 } });
    assert.equal(neqFilter.match({ post_type: 'meta_event' }), true);

    const notEqFilter = compileFilter({
      sender: { user_id: { '.not': { '.eq': 10000 } } },
    });
    assert.equal(notEqFilter.match({ post_type: 'meta_event' }), true);

    const eqFilter = compileFilter({ 'sender.user_id': 10000 });
    assert.equal(eqFilter.match({ post_type: 'meta_event' }), false);
  });

  it('rejects invalid operators and invalid regex at compile time', () => {
    assert.throws(() => compileFilter({ raw_message: { '.unknown': 'x' } }), FilterCompileError);
    assert.throws(() => compileFilter({ raw_message: { '.regex': '[unclosed' } }), FilterCompileError);
    assert.throws(() => compileFilter({ '.or': { not: 'an array' } }), FilterCompileError);
  });
});
