import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseConversationText,
  parseConversationHtml,
  normalizeChatMessages,
} from '../src/cdp.js';

test('parseConversationText separates You said, Agent working, and Agent said', () => {
  const raw = [
    'Conversation Log',
    'You said',
    'Fix the login bug',
    'Agent working',
    '1. Inspect auth.js Done',
    '2. Update handler In progress',
    'Agent said',
    'I fixed the login bug.',
    'Ask anything, @ to mention',
  ].join('\n');

  const msgs = parseConversationText(raw);
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[0].text, 'Fix the login bug');
  assert.equal(msgs[1].role, 'agent');
  assert.match(msgs[1].text, /^Agent working/);
  assert.equal(msgs[2].role, 'agent');
  assert.equal(msgs[2].text, 'I fixed the login bug.');
});

test('normalizeChatMessages splits Agent working leaked into user bubble and formats step card', () => {
  const input = [
    {
      role: 'user',
      text: 'Update UI\nAgent working\nInspect index.htmlDoneApply CSS changesIn progressVerify syntaxNot started',
      html: '',
    },
  ];

  const normalized = normalizeChatMessages(input);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].role, 'user');
  assert.equal(normalized[0].text, 'Update UI');
  assert.equal(normalized[1].role, 'agent');
  assert.match(normalized[1].text, /✓ Inspect index\.html \(Done\)/);
  assert.match(normalized[1].text, /⋯ Apply CSS changes \(In progress\)/);
  assert.match(normalized[1].text, /○ Verify syntax \(Not started\)/);
  assert.match(normalized[1].html, /class="ag-working-card"/);
});

test('parseConversationHtml extracts user and agent messages cleanly', () => {
  const html = 'Conversation Log You said<p>Hello</p>\nAgent said<p>Hi there!</p> Ask anything';
  const msgs = parseConversationHtml(html);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].role, 'user');
  assert.equal(msgs[0].text, 'Hello');
  assert.equal(msgs[1].role, 'agent');
  assert.equal(msgs[1].text, 'Hi there!');
});
